#!/usr/bin/env node
/**
 * Universal, zero-dependency Code Impact & Blast-Radius Analyzer (`impact_map_cli.mjs`)
 * Parses a git diff and scans a repository directory to produce a deterministic IMPACT_REPORT:
 *   1. Noise-filtered changed files summary (skips lockfiles, binaries, generated bundles, version-only bumps)
 *   2. Blast Radius: callers/consumers across the repo for changed functions (including body-only edits), exports, classes, structs, keys, events, DOM IDs
 *   3. Lifecycle / Reset Symmetry: newly added state/storage keys verified against reset/clear/cleanup function bodies
 *   4. DOM / Contract Integrity: added/removed HTML/template IDs and data-* attrs cross-checked against JS/TS/templates/CSS
 *   5. Risk Radar: deterministic pattern flags in added/modified lines (Top-Layer dialogs, number formatting, async/Worker, storage/security, division/JSON)
 *
 * Optional repo config: `.impactmaprc.json` in `<repo_dir>` with `{ ignoreDirs, extraNoisePaths, extraStateRoots, extraRiskPatterns }`.
 *
 * Usage:
 *   node impact_map_cli.mjs <repo_dir> <diff_file> [out_report_file]
 */
import fs from 'node:fs';
import path from 'node:path';

const [, , repoDirArg, diffFileArg, outFileArg] = process.argv;
if (!repoDirArg || !diffFileArg) {
  console.error('Usage: node impact_map_cli.mjs <repo_dir> <diff_file> [out_report_file]');
  process.exit(1);
}

const repoDir = path.resolve(repoDirArg);
const diffFilePath = path.resolve(diffFileArg);

if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
  console.error(`Error: repo_dir not found or not a directory: ${repoDir}`);
  process.exit(1);
}
if (!fs.existsSync(diffFilePath) || !fs.statSync(diffFilePath).isFile()) {
  console.error(`Error: diff_file not found: ${diffFilePath}`);
  process.exit(1);
}

/**
 * Reads a text file handling UTF-8 (with or without BOM) and UTF-16LE/BE (common with PowerShell 5.1 `>` redirection).
 */
function readTextSmart(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  return buf.toString('utf8');
}

const rawDiff = readTextSmart(diffFilePath);

function loadRepoConfig(dir) {
  const cfgPath = path.join(dir, '.impactmaprc.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const parsed = JSON.parse(readTextSmart(cfgPath));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const repoCfg = loadRepoConfig(repoDir);

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'target', 'dist', 'build', '.next', '.nuxt', '.svelte-kit',
  '__pycache__', '.venv', 'venv', 'pkg', 'vendor', 'coverage',
  'samples', 'test_datasets', 'reports', 'prototypes',
  ...(Array.isArray(repoCfg.ignoreDirs) ? repoCfg.ignoreDirs.filter((s) => typeof s === 'string') : [])
]);

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx',
  '.html', '.htm', '.vue', '.svelte',
  '.py', '.rs', '.go', '.java', '.css',
  '.rb', '.php', '.cs', '.kt', '.swift', '.c', '.cpp', '.h', '.hpp'
]);
const MARKUP_EXT_RE = /\.(html?|vue|svelte|jsx|tsx)$/i;
const JS_TS_EXT_RE = /\.(?:m|c)?[jt]sx?$|\.(?:vue|svelte)$/i;

const NOISE_PATH_RES = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|VERSION|pkg\/.*\.(wasm|js|d\.ts)|.*\.min\.(js|css)|.*\.map)$/i,
  ...(Array.isArray(repoCfg.extraNoisePaths)
    ? repoCfg.extraNoisePaths.map((p) => { try { return typeof p === 'string' ? new RegExp(p, 'i') : null; } catch { return null; } }).filter(Boolean)
    : [])
];

// Strict version-bump matcher with trailing anchors: avoids hiding logic edits on the same line
const VERSION_BUMP_LINE_RE = new RegExp(
  [
    '^\\s*["\']?softwareVersion["\']?\\s*[:=]\\s*["\']?v?\\d+(?:\\.\\d+)*(?:[-+][\\w.-]+)?["\']?\\s*[,;]?\\s*$',
    '^\\s*<meta\\s+name=["\']version["\']\\s+content=["\']v?\\d+(?:\\.\\d+)*(?:[-+][\\w.-]+)?["\']\\s*\\/?>\\s*$',
    '^\\s*["\']?version["\']?\\s*[:=]\\s*["\']?v?\\d+(?:\\.\\d+)*(?:[-+][\\w.-]+)?["\']?\\s*[,;]?\\s*$',
    '^\\s*(?:export\\s+)?(?:(?:const|let|var|pub\\s+const)\\s+)?(?:APP_)?VERSION\\s*[:=]\\s*["\']?v?\\d+(?:\\.\\d+)*(?:[-+][\\w.-]+)?["\']?\\s*[,;]?\\s*$',
    '^\\s*__version__\\s*=\\s*["\']v?\\d+(?:\\.\\d+)*(?:[-+][\\w.-]+)?["\']\\s*$'
  ].join('|')
);
const QUERY_VERSION_RE = /\?v=\d+(?:\.\d+)*/g;

function isQueryVersionOnlyPair(addedLines, removedLines) {
  if (addedLines.length === 0 || addedLines.length !== removedLines.length) return false;
  const norm = (lines) => lines
    .map((t) => {
      const trimmed = t.trim();
      QUERY_VERSION_RE.lastIndex = 0;
      if (!QUERY_VERSION_RE.test(trimmed)) return null;
      return trimmed.replace(QUERY_VERSION_RE, '?v=__V__');
    })
    .sort();
  const aNorm = norm(addedLines);
  const rNorm = norm(removedLines);
  if (aNorm.includes(null) || rNorm.includes(null)) return false;
  return aNorm.every((v, i) => v === rNorm[i]);
}

const STATE_ROOTS = [
  'state', 'cfg', 'config', 'opts', 'settings', 'filters', 'store',
  ...(Array.isArray(repoCfg.extraStateRoots) ? repoCfg.extraStateRoots.filter((s) => typeof s === 'string' && /^[A-Za-z_]\w*$/.test(s)) : [])
];
const STATE_ASSIGN_RE = new RegExp(`\\b(?:${STATE_ROOTS.join('|')})\\.([A-Za-z_]\\w{2,})\\s*=(?!=)`, 'g');

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unquoteGitPath(raw) {
  let p = raw.trim();
  if (p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < p.length; i++) {
      if (p[i] === '\\' && i + 1 < p.length) {
        const oct = p.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(parseInt(oct, 8));
          i += 3;
          continue;
        }
        const esc = p[++i];
        const map = { n: 10, r: 13, t: 9, '"': 34, '\\': 92 };
        bytes.push(map[esc] !== undefined ? map[esc] : esc.charCodeAt(0));
      } else {
        const code = p.charCodeAt(i);
        let ch = p[i];
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < p.length) {
          const next = p.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            ch = p.slice(i, i + 2);
            i++;
          }
        }
        for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      }
    }
    p = Buffer.from(bytes).toString('utf8');
  }
  return p.replace(/\\/g, '/').replace(/^[ab]\//, '');
}

function parseDiffFilePath(hdr, headerLines) {
  // Prefer +++ b/... (or --- a/... for deleted files) from header lines before first @@
  const plusLine = headerLines.find((l) => l.startsWith('+++ '));
  if (plusLine) {
    const target = plusLine.slice(4).trim();
    if (target && target !== '/dev/null') return unquoteGitPath(target);
  }
  const minusLine = headerLines.find((l) => l.startsWith('--- '));
  if (minusLine) {
    const src = minusLine.slice(4).trim();
    if (src && src !== '/dev/null') return unquoteGitPath(src);
  }
  // Fallback to diff --git header (handles unquoted, both-quoted, and mixed one-quoted rename headers)
  const qSecond = hdr.match(/^("(?:[^"\\]|\\.)+"|a\/.+?)\s+("(?:[^"\\]|\\.)+")$/);
  if (qSecond) return unquoteGitPath(qSecond[2]);
  const qFirst = hdr.match(/^"(?:[^"\\]|\\.)+"\s+(b\/.+)$/);
  if (qFirst) return unquoteGitPath(qFirst[1]);
  const um = hdr.match(/^a\/(.+?)\s+b\/(.+)$/);
  return um ? um[2].replace(/\\/g, '/') : 'unknown';
}

// 1. Parse git diff into per-file hunks (preserving hunk header contexts & line numbers)
function parseDiff(diffText) {
  const files = [];
  const chunks = diffText.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const hdr = lines[0] || '';
    const firstHunkIdx = lines.findIndex((l) => l.startsWith('@@ '));
    const headerLines = firstHunkIdx === -1 ? lines : lines.slice(0, firstHunkIdx);
    const filePath = parseDiffFilePath(hdr, headerLines);
    const isBinary = headerLines.some((l) => l.startsWith('Binary files ') || l.startsWith('GIT binary patch'));
    const added = [];
    const removed = [];
    const hunks = [];
    let curHunk = null;
    let curLine = 0;
    let inHunk = false;

    for (let idx = 1; idx < lines.length; idx++) {
      const l = lines[idx];
      const hm = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(?:\s*(.+))?$/);
      if (hm) {
        inHunk = true;
        curLine = Number(hm[1]);
        curHunk = {
          context: hm[2] && hm[2].trim() ? hm[2].trim() : '',
          addedLines: [],
          removedLines: []
        };
        hunks.push(curHunk);
        continue;
      }
      if (!inHunk) continue;
      if (l.startsWith('+')) {
        if (curHunk) curHunk.addedLines.push(curLine);
        added.push({ line: curLine++, text: l.slice(1) });
      } else if (l.startsWith('-')) {
        if (curHunk && curLine > 0) curHunk.removedLines.push(curLine);
        removed.push({ line: curLine, text: l.slice(1) });
      } else if (l.startsWith('\\')) {
        // "\ No newline at end of file"
        continue;
      } else {
        curLine++;
      }
    }

    const isNoisePath = isBinary || NOISE_PATH_RES.some((re) => re.test(filePath));
    const nonVersionAdded = added.filter((a) => a.text.trim() && !VERSION_BUMP_LINE_RE.test(a.text)).map((a) => a.text);
    const nonVersionRemoved = removed.filter((r) => r.text.trim() && !VERSION_BUMP_LINE_RE.test(r.text)).map((r) => r.text);
    const remainingAreQueryVersionOnly =
      (nonVersionAdded.length === 0 && nonVersionRemoved.length === 0) ||
      isQueryVersionOnlyPair(nonVersionAdded, nonVersionRemoved);
    const isVersionOnly = !isNoisePath && (added.length + removed.length > 0) && remainingAreQueryVersionOnly;
    files.push({ filePath, isBinary, isNoisePath, isVersionOnly, added, removed, hunks });
  }
  return files;
}

// 2. Recursively collect repo code files (pre-splitting lines once for fast scanning)
function walkRepo(dir, relBase = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') && ent.name !== '.github') continue;
    if (IGNORE_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      out.push(...walkRepo(full, rel));
    } else if (CODE_EXTS.has(path.extname(ent.name).toLowerCase())) {
      try {
        const stat = fs.statSync(full);
        if (stat.size <= 600_000) {
          const content = fs.readFileSync(full, 'utf8');
          out.push({ rel, full, content, lines: content.split(/\r?\n/) });
        }
      } catch {
        // skip unreadable
      }
    }
  }
  return out;
}

// 3. Extract symbols, keys, events, DOM IDs & data-* attrs from diff + enclosing repo context
const STOP_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'const', 'let', 'var', 'function',
  'async', 'await', 'new', 'true', 'false', 'null', 'undefined', 'this', 'class', 'import',
  'export', 'from', 'default', 'render', 'init', 'main', 'test', 'get', 'set', 'add', 'map',
  'filter', 'reduce', 'forEach', 'length', 'value', 'text', 'data', 'item', 'list', 'type',
  'name', 'style', 'width', 'height', 'color', 'index', 'count', 'total', 'label', 'title',
  'else', 'try', 'finally', 'throw', 'with', 'constructor', 'super', 'match', 'impl', 'pub', 'mut', 'self'
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'yield', 'await', 'else', 'do'
]);

const JS_TS_DECL_RES = [
  /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_]\w{2,})\s*[<(]/g,
  /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w{2,})\s*(?::\s*[^=]+)?=\s*(?:async\s+)?(?:<[^>]+>\s*)?(?:\([^)]*\)(?:\s*:\s*[^=]+)?|[A-Za-z_]\w*)\s*=>/g,
  /^\s*(?:(?:public|private|protected|static|readonly|override|get|set|async)\s+)*([A-Za-z_]\w{2,})\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?::\s*[^{;]+)?\{/g,
  /\b(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_]\w{2,})\b/g
];

const RUST_DECL_RES = [
  /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|const|type)\s+([A-Za-z_]\w{2,})\b/g
];

const PYTHON_DECL_RES = [
  /\b(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w{2,})\b/g
];

const GO_DECL_RES = [
  /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w{2,})\s*[<(]/g,
  /\btype\s+([A-Za-z_]\w{2,})\s+(?:struct|interface)\b/g
];

const GENERIC_DECL_RES = [
  /\b(?:class|interface|enum|struct|record)\s+([A-Za-z_]\w{2,})\b/g,
  /^\s*(?:(?:public|private|protected|static|final|virtual|override|async)\s+)+[A-Za-z0-9_<>,\[\]\s*?]+\s+([A-Za-z_]\w{2,})\s*\([^)]*\)\s*\{/g
];

function getDeclRegexesForFile(filePath) {
  if (/\.rs$/i.test(filePath)) return RUST_DECL_RES;
  if (/\.py$/i.test(filePath)) return PYTHON_DECL_RES;
  if (/\.go$/i.test(filePath)) return GO_DECL_RES;
  if (JS_TS_EXT_RE.test(filePath)) return JS_TS_DECL_RES;
  return GENERIC_DECL_RES;
}

function extractDeclNames(text, filePath) {
  const names = [];
  if (!text || /^\s*(?:\/\/|#|\/\*|\*)/.test(text)) return names;
  const regexes = getDeclRegexesForFile(filePath);
  for (const re of regexes) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (m[1] && m[1].length >= 3 && !STOP_WORDS.has(m[1])) names.push(m[1]);
    }
  }
  return names;
}

function findEnclosingSymbol(repoLines, oneBasedLine, filePath) {
  if (!repoLines || repoLines.length === 0) return null;
  const startIdx = Math.min(Math.max(0, oneBasedLine - 1), repoLines.length - 1);

  // If the edited line itself is a declaration, return it directly
  const directNames = extractDeclNames(repoLines[startIdx] || '', filePath);
  if (directNames.length > 0) return directNames[0];

  // If the edited line is blank, look nearby for a non-empty line to infer indentation
  let refLine = repoLines[startIdx] || '';
  if (!refLine.trim()) {
    for (let offset = 1; offset <= 5; offset++) {
      if (startIdx + offset < repoLines.length && repoLines[startIdx + offset].trim()) {
        refLine = repoLines[startIdx + offset];
        break;
      }
      if (startIdx - offset >= 0 && repoLines[startIdx - offset].trim()) {
        refLine = repoLines[startIdx - offset];
        break;
      }
    }
  }
  if (!refLine.trim()) return null;
  const targetIndent = refLine.match(/^\s*/)[0].length;
  // Top-level lines (indent 0, e.g. closing `}` or module-level code) have no enclosing symbol
  if (targetIndent === 0) return null;

  const minIdx = Math.max(0, startIdx - 120);
  let effectiveTargetIndent = targetIndent;
  for (let i = startIdx - 1; i >= minIdx; i--) {
    const line = repoLines[i];
    if (!line || !line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    // Track closing braces on intermediate indentation levels: any declaration at >= indent above it is already closed
    if (/^\s*\}/.test(line) && indent < effectiveTargetIndent) {
      effectiveTargetIndent = indent;
      if (effectiveTargetIndent === 0) break;
      continue;
    }
    // Enclosing declaration must be strictly less indented than the current open block
    if (indent >= effectiveTargetIndent) continue;
    const names = extractDeclNames(line, filePath);
    if (names.length > 0) {
      // Skip single-line already-closed block declarations (e.g. `const helper = () => { return 1; };`)
      const cleanedDecl = stripStringsAndLineComments(line, getLangGroup(filePath)).trim();
      if (cleanedDecl.includes('{') && /\}\s*;?\s*$/.test(cleanedDecl)) {
        let bal = 0;
        for (const ch of cleanedDecl) {
          if (ch === '{') bal++;
          else if (ch === '}') bal--;
        }
        if (bal <= 0) continue;
      }
      return names[0];
    }
  }
  return null;
}

function extractOpeningTags(content) {
  const tags = [];
  const len = content.length;
  const MAX_TAG_LEN = 2000;
  for (let i = 0; i < len; i++) {
    if (content[i] !== '<') continue;
    if (!/[A-Za-z]/.test(content[i + 1] || '')) continue;
    // Advance past tag name and require a valid tag-name delimiter (whitespace, `/`, or `>`)
    let nameEnd = i + 2;
    while (nameEnd < len && /[A-Za-z0-9:_-]/.test(content[nameEnd])) nameEnd++;
    const afterName = content[nameEnd];
    if (!afterName || !/[\s/>]/.test(afterName)) continue;

    let j = nameEnd;
    const limit = Math.min(len, i + MAX_TAG_LEN);
    let quote = null;
    let braceDepth = 0;
    while (j < limit) {
      const ch = content[j];
      if (quote) {
        if (ch === '\\') { j += 2; continue; }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}' && braceDepth > 0) {
        braceDepth--;
      } else if (ch === ';' && braceDepth === 0) {
        // Semicolon outside quotes/braces means this `<ident` is JS/TS code, not an HTML tag
        break;
      } else if (ch === '>' && braceDepth === 0) {
        tags.push(content.slice(i, j + 1));
        i = j;
        break;
      }
      j++;
    }
  }
  return tags;
}

function stripMarkupCommentsAndScripts(content) {
  return content.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function extractHtmlBlocks(content, tagName) {
  const re = new RegExp(`<!--[\\s\\S]*?-->|<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  const blocks = [];
  for (const m of content.matchAll(re)) {
    if (m[1] !== undefined) blocks.push(m[1]);
  }
  return blocks.join('\n');
}

function extractTagDataAttrs(text) {
  const attrs = [];
  if (!text) return attrs;
  // Strip quoted attribute values and JSX `{...}` expression values so class="data-..." or handlers are never treated as data-* attrs
  const withoutAttrValues = text
    .replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=""')
    .replace(/=\s*\{[^{}]*\}/g, '={}');
  for (const m of withoutAttrValues.matchAll(/(?:^|[\s<])(data-[a-z][a-z0-9-]{1,})(?=\s*=|\s*\/?>|\s|$)/gi)) {
    attrs.push(m[1].toLowerCase());
  }
  return attrs;
}

function extractDiffLineDataAttrs(line) {
  if (!line || /^\s*(?:<!--|\/\/|\/\*|\*)/.test(line)) return [];
  const noComments = line.replace(/<!--[\s\S]*?-->/g, '');
  if (!noComments.trim()) return [];
  const attrs = [];
  if (noComments.includes('<')) {
    // 1. Complete opening tags on this line
    for (const tag of extractOpeningTags(noComments)) {
      attrs.push(...extractTagDataAttrs(tag));
    }
    // 2. Prefix before first `<` if it closes a preceding multiline opening tag (e.g. `data-old="1"><span>`)
    const firstLt = noComments.indexOf('<');
    if (firstLt > 0) {
      const prefix = noComments.slice(0, firstLt);
      const closeGt = prefix.indexOf('>');
      if (closeGt !== -1) {
        const cleanedPrefix = prefix.slice(0, closeGt).replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=""');
        for (const m of cleanedPrefix.matchAll(/(?:^|\s)(data-[a-z][a-z0-9-]{1,})(?=\s*=)/gi)) {
          attrs.push(m[1].toLowerCase());
        }
      }
    }
    // 3. Unclosed multiline opening tag at end of line (e.g. `<div class="card" data-old="1"`)
    const lastOpenIdx = noComments.lastIndexOf('<');
    if (lastOpenIdx !== -1 && /[A-Za-z]/.test(noComments[lastOpenIdx + 1] || '')) {
      const tail = noComments.slice(lastOpenIdx);
      if (extractOpeningTags(tail).length === 0) {
        attrs.push(...extractTagDataAttrs(tail));
      }
    }
    return attrs;
  }
  // Multi-line tag attribute continuation (no `<` on this line): require `=` to avoid matching plain prose
  const withoutAttrValues = noComments.replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=""');
  for (const m of withoutAttrValues.matchAll(/(?:^|\s)(data-[a-z][a-z0-9-]{1,})(?=\s*=)/gi)) {
    attrs.push(m[1].toLowerCase());
  }
  return attrs;
}

function extractDataAttrsFromFullMarkup(content) {
  const attrs = [];
  const cleaned = stripMarkupCommentsAndScripts(content);
  for (const tag of extractOpeningTags(cleaned)) {
    attrs.push(...extractTagDataAttrs(tag));
  }
  return attrs;
}

function camelToDataAttr(camel) {
  return 'data-' + camel.replace(/([A-Z])/g, '-$1').toLowerCase();
}

function extractSymbols(diffFiles, repoFileMap) {
  const changedFuncs = new Map(); // name -> Set(file)
  const storageKeys = new Map();  // key -> Set(file)
  const envKeys = new Map();      // ENV_VAR -> Set(file)
  const eventNames = new Map();   // evt -> Set(file)
  const addedDomIds = new Set();
  const removedDomIds = new Set();
  const addedDataAttrs = new Set();
  const removedDataAttrs = new Set();
  const jsReferencedIds = new Map(); // id -> Set(file)
  const addedStateKeys = new Map();  // state.foo -> Set(file)

  const addTo = (map, k, file) => {
    if (!k || k.length < 3 || STOP_WORDS.has(k)) return;
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(file);
  };

  for (const f of diffFiles) {
    if (f.isNoisePath || f.isVersionOnly) continue;
    const isHtml = /\.html?$/i.test(f.filePath);
    const isMarkup = MARKUP_EXT_RE.test(f.filePath);
    const allLines = [...f.added.map((x) => x.text), ...f.removed.map((x) => x.text)];

    // 3a/3b. Per-hunk enclosing symbol resolution: scan upwards from modified lines in repo file,
    // falling back to that hunk's `@@ ... @@ <ctx>` only when repo file is missing or scan returned nothing
    const rf = repoFileMap.get(f.filePath);
    for (const hunk of f.hunks) {
      let hunkFound = false;
      if (rf && !isHtml) {
        const probeLines = new Set([...hunk.addedLines, ...hunk.removedLines]);
        for (const ln of probeLines) {
          const enc = findEnclosingSymbol(rf.lines, ln, f.filePath);
          if (enc) {
            addTo(changedFuncs, enc, f.filePath);
            hunkFound = true;
          }
        }
      }
      if ((!rf || !hunkFound) && hunk.context) {
        for (const sym of extractDeclNames(hunk.context, f.filePath)) addTo(changedFuncs, sym, f.filePath);
      }
    }

    for (const text of allLines) {
      for (const sym of extractDeclNames(text, f.filePath)) addTo(changedFuncs, sym, f.filePath);

      // Storage keys (string literals)
      for (const re of [
        /(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*['"`]([^'"`]{2,})['"`]/g,
        /(?:objectStore|createObjectStore)\(\s*['"`]([^'"`]{2,})['"`]/g
      ]) {
        for (const m of text.matchAll(re)) addTo(storageKeys, m[1], f.filePath);
      }

      // Env var keys (identifiers)
      for (const re of [
        /process\.env\.([A-Z0-9_]{3,})/g,
        /import\.meta\.env\.([A-Z0-9_]{3,})/g,
        /os\.environ(?:\.get\s*\(|\s*\[)\s*['"`]([A-Z0-9_]{3,})['"`]/g,
        /os\.getenv\(\s*['"`]([A-Z0-9_]{3,})['"`]/g
      ]) {
        for (const m of text.matchAll(re)) addTo(envKeys, m[1], f.filePath);
      }

      // Custom events / message types
      for (const re of [
        /new\s+CustomEvent\(\s*['"`]([^'"`]{2,})['"`]/g,
        /addEventListener\(\s*['"`]([A-Za-z][A-Za-z0-9:_-]{3,})['"`]/g
      ]) {
        for (const m of text.matchAll(re)) {
          const ev = m[1];
          if (!/^(click|input|change|submit|keydown|keyup|focus|blur|scroll|resize|load|close|toggle|pointerdown|pointerup|pointerenter|pointerleave|mouseenter|mouseleave|mousedown|mouseup|beforematch)$/.test(ev.toLowerCase())) {
            addTo(eventNames, ev, f.filePath);
          }
        }
      }

      // JS DOM ID references (also covers inline <script> inside .html files)
      for (const re of [
        /getElementById\(\s*['"`]([A-Za-z_][\w-]{2,})['"`]\s*\)/g,
        /querySelector(?:All)?\(\s*['"`]#([A-Za-z_][\w-]{2,})['"`]\s*\)/g
      ]) {
        for (const m of text.matchAll(re)) addTo(jsReferencedIds, m[1], f.filePath);
      }
    }

    // Track added/removed DOM IDs, data-* attrs & added state fields
    const isNonTagJsCodeLine = (t) =>
      !/<[A-Za-z]/.test(t) &&
      !/(?:^|\s)data-[a-z][a-z0-9-]{1,}\s*=/i.test(t) &&
      (/^\s*(?:\/\/|\/\*|\*)/.test(t) || /(?:querySelector|getAttribute|classList|dataset\.)/.test(t));
    const stripInlineHtmlComments = (t) => (/^\s*<!--/.test(t) ? '' : t.replace(/<!--[\s\S]*?-->/g, ''));

    for (const a of f.added) {
      if (isMarkup) {
        const cleanedMarkupLine = stripInlineHtmlComments(a.text);
        for (const m of cleanedMarkupLine.matchAll(/\bid\s*=\s*["']([A-Za-z_][\w-]{2,})["']/g)) addedDomIds.add(m[1]);
        if (!isNonTagJsCodeLine(a.text)) {
          for (const attr of extractDiffLineDataAttrs(a.text)) addedDataAttrs.add(attr);
        }
      }
      if (!isHtml) {
        STATE_ASSIGN_RE.lastIndex = 0;
        for (const m of a.text.matchAll(STATE_ASSIGN_RE)) {
          addTo(addedStateKeys, m[1], f.filePath);
        }
      }
    }
    for (const r of f.removed) {
      if (isMarkup) {
        const cleanedMarkupLine = stripInlineHtmlComments(r.text);
        for (const m of cleanedMarkupLine.matchAll(/\bid\s*=\s*["']([A-Za-z_][\w-]{2,})["']/g)) removedDomIds.add(m[1]);
        if (!isNonTagJsCodeLine(r.text)) {
          for (const attr of extractDiffLineDataAttrs(r.text)) removedDataAttrs.add(attr);
        }
      }
    }
  }

  // Only truly removed IDs and data-* attrs (not re-added in same diff)
  for (const id of addedDomIds) removedDomIds.delete(id);
  for (const attr of addedDataAttrs) removedDataAttrs.delete(attr);

  return {
    changedFuncs, storageKeys, envKeys, eventNames,
    addedDomIds, removedDomIds, addedDataAttrs, removedDataAttrs,
    jsReferencedIds, addedStateKeys
  };
}

// 4. Scan repo for cross-file consumers, reset symmetry, DOM integrity, and Risk Radar
const diffFiles = parseDiff(rawDiff);
const activeDiffFiles = diffFiles.filter((f) => !f.isNoisePath && !f.isVersionOnly);
const noiseCount = diffFiles.filter((f) => f.isNoisePath).length;
const versionOnlyCount = diffFiles.filter((f) => f.isVersionOnly).length;
const repoFiles = walkRepo(repoDir);
const repoFileMap = new Map(repoFiles.map((rf) => [rf.rel, rf]));
const symbols = extractSymbols(diffFiles, repoFileMap);

// Collect all DOM IDs and data-* attrs currently present across HTML, templates, JSX/TSX, Vue/Svelte & JS/TS snippets
const allDomIds = new Set();
const allMarkupDataAttrs = new Set();
for (const rf of repoFiles) {
  if (/\.css$/i.test(rf.rel)) continue;
  const isHtmlFile = /\.html?$/i.test(rf.rel);
  if (MARKUP_EXT_RE.test(rf.rel)) {
    const cleanedMarkup = stripMarkupCommentsAndScripts(rf.content);
    for (const m of cleanedMarkup.matchAll(/\bid\s*=\s*["']([A-Za-z_][\w-]{2,})["']/g)) allDomIds.add(m[1]);
    for (const attr of extractDataAttrsFromFullMarkup(rf.content)) allMarkupDataAttrs.add(attr);
  }
  if (JS_TS_EXT_RE.test(rf.rel) || isHtmlFile) {
    const isSfcOrHtml = isHtmlFile || /\.(?:vue|svelte)$/i.test(rf.rel);
    // Capture programmatic setters (`el.id = ...`, `setAttribute('data-...', ...)`, `el.dataset.foo = ...`)
    // across JS/TS, JSX/TSX, Vue/Svelte, and inline HTML `<script>` blocks
    const scriptContent = isSfcOrHtml ? extractHtmlBlocks(rf.content, 'script') : rf.content;
    if (scriptContent) {
      for (const m of scriptContent.matchAll(/\.id\s*=\s*['"]([A-Za-z_][\w-]{2,})['"]/g)) allDomIds.add(m[1]);
      for (const m of scriptContent.matchAll(/setAttribute\(\s*['"](data-[a-z][a-z0-9-]{1,})['"]/gi)) {
        allMarkupDataAttrs.add(m[1].toLowerCase());
      }
      for (const m of scriptContent.matchAll(/\.dataset\.([a-zA-Z][a-zA-Z0-9]*)\s*=(?!=)/g)) {
        allMarkupDataAttrs.add(camelToDataAttr(m[1]));
      }
      if (!MARKUP_EXT_RE.test(rf.rel) || isSfcOrHtml) {
        for (const tag of extractOpeningTags(scriptContent)) {
          for (const m of tag.matchAll(/\bid\s*=\s*["']([A-Za-z_][\w-]{2,})["']/g)) allDomIds.add(m[1]);
          for (const attr of extractTagDataAttrs(tag)) allMarkupDataAttrs.add(attr);
        }
      }
    }
  }
}

// Blast radius: find cross-file usages with separate per-file & total caps + truncation counts
function buildSymbolRegex(sym, matchMode) {
  const esc = escapeRegExp(sym);
  if (matchMode === 'literal') {
    return new RegExp(`(?<![A-Za-z0-9_.:/-])${esc}(?![A-Za-z0-9_.:/-])`);
  }
  return new RegExp(`\\b${esc}\\b`);
}

function findConsumers(symbolMap, maxSymbols = 18, matchMode = 'ident', maxPerFile = 4, maxTotalHits = 12) {
  const results = [];
  let totalMatchedSymbols = 0;
  for (const [sym, originFiles] of symbolMap.entries()) {
    const re = buildSymbolRegex(sym, matchMode);
    const hits = [];
    let totalHits = 0;
    for (const rf of repoFiles) {
      if (originFiles.has(rf.rel)) continue;
      let fileHits = 0;
      for (let i = 0; i < rf.lines.length; i++) {
        if (re.test(rf.lines[i])) {
          totalHits++;
          if (fileHits < maxPerFile && hits.length < maxTotalHits) {
            hits.push(`${rf.rel}:${i + 1}`);
            fileHits++;
          }
        }
      }
    }
    if (totalHits > 0) {
      totalMatchedSymbols++;
      if (results.length < maxSymbols) {
        results.push({ sym, origins: [...originFiles], hits, totalHits });
      }
    }
  }
  return { results, truncatedSymbols: Math.max(0, totalMatchedSymbols - results.length) };
}

const funcConsumers = findConsumers(symbols.changedFuncs, 18, 'ident');
const storageConsumers = findConsumers(symbols.storageKeys, 10, 'literal');
const envConsumers = findConsumers(symbols.envKeys, 10, 'ident');
const eventConsumers = findConsumers(symbols.eventNames, 10, 'literal');

// DOM & data-* contract integrity checks
const missingDomIds = [];
for (const [id, originFiles] of symbols.jsReferencedIds.entries()) {
  if (!allDomIds.has(id) && allDomIds.size > 0) {
    missingDomIds.push(`${id} (referenced in ${[...originFiles].join(', ')})`);
  }
}

const orphanedRemovedIds = [];
for (const id of symbols.removedDomIds) {
  // Skip if ID is still defined in another HTML/template/JS snippet
  if (allDomIds.has(id)) continue;
  const esc = escapeRegExp(id);
  const codeRe = new RegExp(`(?:getElementById|getElementsByName)\\s*\\(\\s*['"\`]${esc}['"\`]|['"\`][^'"\`\\r\\n]*#${esc}(?![A-Za-z0-9_-])`);
  const cssRe = new RegExp(`#${esc}(?![A-Za-z0-9_-])`);
  const hits = [];
  for (const rf of repoFiles) {
    if (/\.(?:html?|vue|svelte)$/i.test(rf.rel)) {
      const scripts = extractHtmlBlocks(rf.content, 'script');
      const styles = extractHtmlBlocks(rf.content, 'style');
      if (codeRe.test(scripts) || cssRe.test(styles)) hits.push(rf.rel);
      continue;
    }
    const isCss = /\.css$/i.test(rf.rel);
    if ((isCss ? cssRe : codeRe).test(rf.content)) hits.push(rf.rel);
  }
  if (hits.length > 0) orphanedRemovedIds.push(`#${id} still referenced in: ${hits.join(', ')}`);
}

function dataAttrToCamel(attr) {
  return attr.replace(/^data-/i, '').replace(/-([a-z0-9])/gi, (_, c) => c.toUpperCase());
}

const orphanedDataAttrs = [];
for (const attr of symbols.removedDataAttrs) {
  if (allMarkupDataAttrs.has(attr)) continue;
  const camel = dataAttrToCamel(attr);
  const re = new RegExp(`(?:['"\`\\[]${escapeRegExp(attr)}['"\`\\]=\\s^*~$|]|\\bdataset\\.${escapeRegExp(camel)}\\b)`, 'i');
  const hits = [];
  for (const rf of repoFiles) {
    if (/\.(?:html?|vue|svelte)$/i.test(rf.rel)) {
      const scripts = extractHtmlBlocks(rf.content, 'script');
      const styles = extractHtmlBlocks(rf.content, 'style');
      if (re.test(scripts) || re.test(styles)) hits.push(rf.rel);
      continue;
    }
    if (re.test(rf.content)) hits.push(rf.rel);
  }
  if (hits.length > 0) orphanedDataAttrs.push(`${attr} (dataset.${camel}) still referenced in: ${hits.join(', ')}`);
}

// Reset/Clear lifecycle symmetry check (extracts actual function bodies)
const RESET_FN_PATTERNS = [
  /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+((?:reset|clear|cleanup|dispose|destroy|wipe|purge|default)[A-Za-z0-9_]*)\s*[<(]/i,
  /\b(?:export\s+)?(?:const|let|var)\s+((?:reset|clear|cleanup|dispose|destroy|wipe|purge|default)[A-Za-z0-9_]*)\s*(?::\s*[^=]+)?=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)\s*(?::\s*[^=]+)?|[A-Za-z_]\w*\s*)=>|\([^);]*$)/i,
  /^\s*(?:(?:public|private|protected|static|async)\s+)*((?:reset|clear|cleanup|dispose|destroy|wipe|purge)[A-Za-z0-9_]*)\s*\([^)]*\)\s*(?::\s*[^{;]+)?\{/i,
  /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+((?:reset|clear|cleanup|dispose|destroy|wipe|purge)[A-Za-z0-9_]*)\s*[<(\s]/i,
  /\b(?:async\s+)?def\s+((?:reset|clear|cleanup|dispose|destroy|wipe|purge)[A-Za-z0-9_]*)\s*\(/i,
  /\bfunc\s+(?:\([^)]*\)\s*)?((?:reset|clear|cleanup|dispose|destroy|wipe|purge)[A-Za-z0-9_]*)\s*[<(]/i
];

function stripStringsAndLineComments(line, lang = 'js', state = null) {
  const st = state || {
    inBlockComment: false,
    inTemplate: false,
    templateStack: [],
    inGoRaw: false,
    inRustRaw: false,
    rustRawHashes: 0,
    inPyTriple: null
  };
  if (!st.templateStack) st.templateStack = [];
  let out = '';
  let i = 0;
  let lastNonWs = '';
  let lastWord = '';
  const len = line.length;

  const scanTemplateText = () => {
    while (i < len) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line[i] === '`') {
        st.inTemplate = false;
        out += '""';
        lastNonWs = '"';
        lastWord = '';
        i++;
        return true;
      }
      if (line[i] === '$' && line[i + 1] === '{') {
        st.inTemplate = false;
        st.templateStack.push(0);
        out += '""';
        lastNonWs = '{';
        lastWord = '';
        i += 2;
        return true;
      }
      i++;
    }
    return false;
  };

  // Continue multiline block comment from previous line
  if (st.inBlockComment) {
    const endIdx = line.indexOf('*/');
    if (endIdx === -1) return '';
    st.inBlockComment = false;
    i = endIdx + 2;
  }

  // Continue multiline JS/TS template literal (`...`) from previous line
  if (st.inTemplate) {
    if (!scanTemplateText()) return '';
  }

  // Continue multiline Go raw string (`...`, no escapes or interpolation) from previous line
  if (st.inGoRaw) {
    const endIdx = line.indexOf('`', i);
    if (endIdx === -1) return '';
    st.inGoRaw = false;
    i = endIdx + 1;
    out += '""';
    lastNonWs = '"';
    lastWord = '';
  }

  // Continue multiline Rust raw string (r#"..."#) from previous line
  if (st.inRustRaw) {
    const closeSeq = '"' + '#'.repeat(st.rustRawHashes || 0);
    const endIdx = line.indexOf(closeSeq, i);
    if (endIdx === -1) return '';
    st.inRustRaw = false;
    st.rustRawHashes = 0;
    i = endIdx + closeSeq.length;
    out += '""';
    lastNonWs = '"';
    lastWord = '';
  }

  // Continue multiline Python triple-quoted string from previous line
  if (st.inPyTriple) {
    const endIdx = line.indexOf(st.inPyTriple, i);
    if (endIdx === -1) return '';
    i = endIdx + 3;
    st.inPyTriple = null;
    out += '""';
    lastNonWs = '"';
    lastWord = '';
  }

  while (i < len) {
    const ch = line[i];
    // Python line comment `#` and triple-quoted strings
    if (lang === 'py') {
      if (ch === '#') break;
      const tri = line.slice(i, i + 3);
      if (tri === '"""' || tri === "'''") {
        out += '""';
        const endIdx = line.indexOf(tri, i + 3);
        if (endIdx === -1) {
          st.inPyTriple = tri;
          break;
        }
        i = endIdx + 3;
        lastNonWs = '"';
        lastWord = '';
        continue;
      }
    }
    // Block comment `/* ... */`
    if (lang !== 'py' && ch === '/' && line[i + 1] === '*') {
      const endIdx = line.indexOf('*/', i + 2);
      if (endIdx === -1) {
        st.inBlockComment = true;
        break;
      }
      i = endIdx + 2;
      continue;
    }
    // Rust raw strings r#"..."# and char literals vs lifetimes ('a, 'static)
    if (lang === 'rs') {
      const prevCh = i > 0 ? line[i - 1] : '';
      if (ch === 'r' && (line[i + 1] === '"' || line[i + 1] === '#') && !/[A-Za-z0-9_]/.test(prevCh)) {
        let hashes = 0;
        let k = i + 1;
        while (k < len && line[k] === '#') { hashes++; k++; }
        if (line[k] === '"') {
          const closeSeq = '"' + '#'.repeat(hashes);
          out += '""';
          const endIdx = line.indexOf(closeSeq, k + 1);
          if (endIdx === -1) {
            st.inRustRaw = true;
            st.rustRawHashes = hashes;
            break;
          }
          i = endIdx + closeSeq.length;
          lastNonWs = '"';
          lastWord = '';
          continue;
        }
      }
      if (ch === "'") {
        const charLit = line.slice(i).match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/);
        if (charLit) {
          out += "''";
          i += charLit[0].length;
          lastNonWs = "'";
          lastWord = '';
        } else {
          out += ch;
          lastNonWs = ch;
          lastWord = '';
          i++;
        }
        continue;
      }
    }
    // Go raw string literal (`...` without escapes or interpolation)
    if (ch === '`' && lang === 'go') {
      out += '""';
      const endIdx = line.indexOf('`', i + 1);
      if (endIdx === -1) {
        st.inGoRaw = true;
        break;
      }
      i = endIdx + 1;
      lastNonWs = '"';
      lastWord = '';
      continue;
    }
    // JS/TS template literal (`...`) with nested `${...}` expression support
    if (ch === '`' && lang === 'js') {
      i++;
      st.inTemplate = true;
      if (!scanTemplateText()) break;
      continue;
    }
    // Track `{` / `}` inside active `${...}` template interpolation
    if (st.templateStack.length > 0) {
      if (ch === '{') {
        st.templateStack[st.templateStack.length - 1]++;
        out += ch;
        lastNonWs = ch;
        lastWord = '';
        i++;
        continue;
      }
      if (ch === '}') {
        const top = st.templateStack[st.templateStack.length - 1];
        if (top > 0) {
          st.templateStack[st.templateStack.length - 1] = top - 1;
          out += ch;
          lastNonWs = ch;
          lastWord = '';
          i++;
          continue;
        }
        // Closes `${...}` and resumes template text
        st.templateStack.pop();
        st.inTemplate = true;
        i++;
        if (!scanTemplateText()) break;
        continue;
      }
    }
    // Single / double quoted string literals
    if (ch === "'" || ch === '"') {
      const q = ch;
      out += '""';
      i++;
      while (i < len) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === q) { i++; break; }
        i++;
      }
      lastNonWs = '"';
      lastWord = '';
      continue;
    }
    // Line comment `//`
    if (ch === '/' && line[i + 1] === '/') {
      break;
    }
    // JS regex literal `/.../` after operator, delimiter, start of line, or regex-prefix keyword (e.g. `return /}/;`)
    const canStartRegex =
      lastNonWs === '' ||
      '(=,:[!&|?{};~+-*%^<>'.includes(lastNonWs) ||
      REGEX_PREFIX_KEYWORDS.has(lastWord);
    if (lang === 'js' && ch === '/' && line[i + 1] !== '*' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len) {
        const rc = line[j];
        if (rc === '\\') { j += 2; continue; }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) {
        while (j < len && /[a-z]/i.test(line[j])) j++;
        out += '/_/';
        i = j;
        lastNonWs = '/';
        lastWord = '';
        continue;
      }
    }
    // Track identifiers for keyword-preceded regexes (ignoring property access like `stats.in / total`)
    if (/[A-Za-z_$]/.test(ch)) {
      let wEnd = i + 1;
      while (wEnd < len && /[A-Za-z0-9_$]/.test(line[wEnd])) wEnd++;
      const word = line.slice(i, wEnd);
      out += word;
      lastWord = lastNonWs === '.' ? '' : word;
      lastNonWs = word[word.length - 1];
      i = wEnd;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      lastNonWs = ch;
      lastWord = '';
    }
    i++;
  }
  return out;
}

function getLangGroup(filePath) {
  if (/\.rs$/i.test(filePath)) return 'rs';
  if (/\.py$/i.test(filePath)) return 'py';
  if (/\.go$/i.test(filePath)) return 'go';
  if (JS_TS_EXT_RE.test(filePath)) return 'js';
  return path.extname(filePath).toLowerCase() || 'other';
}

function extractFunctionBody(lines, startIdx, isPython, lang = 'js') {
  const maxEnd = Math.min(lines.length, startIdx + 150);
  const baseIndent = (lines[startIdx] || '').match(/^\s*/)[0].length;
  if (isPython) {
    const body = [];
    let parenDepth = 0;
    let headerClosed = false;
    const pyState = { inPyTriple: null };
    for (let i = startIdx; i < maxEnd; i++) {
      const l = lines[i];
      const wasInTriple = Boolean(pyState.inPyTriple);
      if (i > startIdx && headerClosed && !wasInTriple && l.trim()) {
        const indent = l.match(/^\s*/)[0].length;
        if (indent <= baseIndent) break;
      }
      body.push(l);
      const cleaned = stripStringsAndLineComments(l, 'py', pyState);
      if (!headerClosed) {
        for (const ch of cleaned) {
          if (ch === '(') parenDepth++;
          else if (ch === ')' && parenDepth > 0) parenDepth--;
          else if (ch === ':' && parenDepth === 0) headerClosed = true;
        }
      }
    }
    return body.join('\n');
  }
  let depth = 0;
  let parenDepth = 0;
  let seenOpen = false;
  let seenArrow = false;
  const commentState = { inBlockComment: false, inTemplate: false, templateStack: [], inGoRaw: false, inRustRaw: false, rustRawHashes: 0 };
  const body = [];
  for (let i = startIdx; i < maxEnd; i++) {
    const l = lines[i];
    const cleaned = stripStringsAndLineComments(l, lang, commentState);
    const trimmed = cleaned.trim();

    // Stop expression-bodied arrow functions without `;` when a new statement begins at <= baseIndent
    if (i > startIdx && seenArrow && !seenOpen && parenDepth === 0 && trimmed) {
      const indent = l.match(/^\s*/)[0].length;
      if (indent <= baseIndent && !/^(?:[.)}\]]|\?|:|&&|\|\||\?\?)/.test(trimmed)) {
        break;
      }
    }

    body.push(l);
    let hitStatementEnd = false;
    for (let ci = 0; ci < cleaned.length; ci++) {
      const ch = cleaned[ci];
      if (!seenOpen) {
        if (ch === '=' && cleaned[ci + 1] === '>' && parenDepth === 0) {
          seenArrow = true;
          ci++;
          continue;
        }
        if (ch === '(') { parenDepth++; continue; }
        if (ch === ')' && parenDepth > 0) { parenDepth--; continue; }
        if (parenDepth > 0) continue;
        if (ch === ';') { hitStatementEnd = true; break; }
      }
      if (ch === '{') { depth++; seenOpen = true; }
      else if (ch === '}') depth--;
    }
    if (hitStatementEnd) break;
    if (seenOpen && depth <= 0) break;

    // Expression-bodied arrow function completed on this line without `;`
    if (seenArrow && !seenOpen && parenDepth === 0 && trimmed && !/(?:=>|[,(\[?:+\-*\/|&]|&&|\|\||\?\?)$/.test(trimmed)) {
      // Peek at next non-empty line to see if it continues the expression (e.g. chained `.foo()`)
      let nextTrimmed = '';
      for (let k = i + 1; k < maxEnd; k++) {
        if (lines[k].trim()) { nextTrimmed = lines[k].trim(); break; }
      }
      if (!nextTrimmed || !/^(?:\.|\?|:|&&|\|\||\?\?)/.test(nextTrimmed)) {
        break;
      }
    }
  }
  return body.join('\n');
}

const activeDiffPathSet = new Set(activeDiffFiles.map((f) => f.filePath));
const resetFunctions = [];
for (const rf of repoFiles) {
  const isAffected = activeDiffPathSet.has(rf.rel);
  const isStateHelper = /(?:^|\/)(?:state|store|reset)[^/]*\.(?:m|c)?[jt]s$/i.test(rf.rel);
  if (!isAffected && !isStateHelper) continue;
  const isPy = /\.py$/i.test(rf.rel);
  const lang = getLangGroup(rf.rel);
  for (let i = 0; i < rf.lines.length; i++) {
    if (/^\s*(?:\/\/|#|\/\*|\*)/.test(rf.lines[i])) continue;
    for (const re of RESET_FN_PATTERNS) {
      const m = rf.lines[i].match(re);
      if (m) {
        resetFunctions.push({
          file: rf.rel,
          line: i + 1,
          name: m[1],
          lang,
          isStateHelper,
          inAffectedFile: isAffected,
          body: extractFunctionBody(rf.lines, i, isPy, lang)
        });
        break;
      }
    }
  }
}

const stateResetWarnings = [];
for (const [key, origins] of symbols.addedStateKeys.entries()) {
  const keyRe = new RegExp(`(?:\\.${escapeRegExp(key)}\\b|\\b${escapeRegExp(key)}\\s*[:=])`);
  for (const origin of origins) {
    const originLang = getLangGroup(origin);
    const scopedResets = resetFunctions.filter((r) => r.lang === originLang && (r.file === origin || r.isStateHelper));
    const candidateResets = scopedResets.length > 0 ? scopedResets : resetFunctions.filter((r) => r.lang === originLang);
    if (candidateResets.length === 0) continue;
    // Check coverage across local resets in the file and same-language state/store helpers
    const covered = candidateResets.some((r) => keyRe.test(r.body));
    if (!covered) {
      const sortedResets = [
        ...candidateResets.filter((r) => r.file === origin),
        ...candidateResets.filter((r) => r.file !== origin)
      ];
      const shown = sortedResets.slice(0, 3).map((r) => `${r.file === origin ? '' : r.file + ':'}${r.name}:${r.line}`).join(', ');
      const extra = sortedResets.length > 3 ? ` (+${sortedResets.length - 3} more)` : '';
      stateResetWarnings.push(`.${key} in ${origin} (не найден в теле reset/clear: ${shown}${extra})`);
    }
  }
}

function getHtmlScriptLineSet(lines) {
  const inScript = new Set();
  let inside = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/<script\b/i.test(l)) inside = true;
    if (inside) inScript.add(i + 1);
    if (/<\/script>/i.test(l)) inside = false;
  }
  return inScript;
}

// Risk Radar in added lines (skips comment-only lines, fixes eval() & division checks, tracks totals)
const RISK_PATTERNS = [
  { id: 'TOP_LAYER', label: 'Dialog/Top-Layer vs Toast/Popover', re: /\bshowModal\s*\(|toast|popover/i },
  { id: 'NUM_FORMAT', label: 'Number formatting (check year/NaN/null)', re: /toLocaleString|Intl\.NumberFormat|\.toFixed\(/ },
  { id: 'ASYNC_RACE', label: 'Async / Fetch / Worker (check race, abort, cleanup)', re: /\bnew\s+Worker\(|fetch\s*\(|Promise\.all|AbortController/ },
  { id: 'STORAGE_PRIVACY', label: 'Storage / Persistence (check privacy, quota & cleanup)', re: /localStorage|sessionStorage|indexedDB|openDB|IDB/i },
  { id: 'DOM_SECURITY', label: 'DOM / HTML / Eval / Dynamic code security', re: /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML|v-html|new\s+Function)\b|\beval\s*\(/ },
  { id: 'DIV_ZERO', label: 'Division by dynamic denominator / JSON.parse', stripStrings: true, codeOnly: true, re: /JSON\.parse\s*\(|(?:\w+|\)|\])\s*\/\s*\(?[A-Za-z_]\w*(?:\.(?:length|size|count|total|sum|len|denom|divisor|denominator))?/ },
  ...(Array.isArray(repoCfg.extraRiskPatterns)
    ? repoCfg.extraRiskPatterns.map((rp) => {
        try {
          if (!rp || !rp.id || !rp.pattern) return null;
          const safeFlags = typeof rp.flags === 'string' ? rp.flags.replace(/[gy]/g, '') : '';
          return { id: rp.id, label: rp.label || rp.id, re: new RegExp(rp.pattern, safeFlags) };
        } catch {
          return null;
        }
      }).filter(Boolean)
    : [])
];

const riskHits = new Map();
for (const f of activeDiffFiles) {
  if (/\.css$/i.test(f.filePath)) continue;
  const fileLang = getLangGroup(f.filePath);
  const isDocFile = /\.(?:md|txt)$/i.test(f.filePath);
  const isHtmlFile = /\.html?$/i.test(f.filePath);
  const htmlScriptLines = isHtmlFile && repoFileMap.has(f.filePath)
    ? getHtmlScriptLineSet(repoFileMap.get(f.filePath).lines)
    : null;
  for (const a of f.added) {
    if (/^\s*(?:\/\/|#|\/\*|\*|<!--)/.test(a.text)) continue;
    const isHtmlScriptLine = Boolean(isHtmlFile && htmlScriptLines && htmlScriptLines.has(a.line));
    const lineLang = isHtmlScriptLine ? 'js' : fileLang;
    const noStrings = stripStringsAndLineComments(a.text, lineLang);
    for (const rp of RISK_PATTERNS) {
      if (rp.codeOnly) {
        if (isDocFile) continue;
        if (isHtmlFile && htmlScriptLines && !isHtmlScriptLine && !/JSON\.parse\s*\(/.test(a.text)) continue;
      }
      let targetText = rp.stripStrings ? noStrings : a.text;
      if (rp.codeOnly && MARKUP_EXT_RE.test(f.filePath) && !isHtmlScriptLine) {
        targetText = targetText.replace(/>[^<{}]+</g, '><');
      }
      if (rp.re.test(targetText)) {
        if (!riskHits.has(rp.id)) riskHits.set(rp.id, { label: rp.label, locs: [], total: 0 });
        const entry = riskHits.get(rp.id);
        entry.total++;
        if (entry.locs.length < 8) entry.locs.push(`${f.filePath}:${a.line}`);
      }
    }
  }
}

// 5. Render deterministic IMPACT_REPORT
const out = [];
out.push('IMPACT_REPORT (детерминированная карта влияния диффа):');
out.push(`- Значимых изменённых файлов: ${activeDiffFiles.length} (отфильтровано шума: ${versionOnlyCount} version-bump, ${noiseCount} бинарников/сэмплов/lock)`);
out.push('- Изменённые файлы с логикой:');
for (const f of activeDiffFiles) {
  out.push(`  * ${f.filePath} (+${f.added.length} / -${f.removed.length})`);
}

function formatConsumerHits(c) {
  const extra = c.totalHits > c.hits.length ? ` ... (+${c.totalHits - c.hits.length} more)` : '';
  return `${c.hits.join(', ')}${extra}`;
}

out.push('');
out.push('### 1. Blast Radius (внешние потребители изменённых функций/ключей/событий)');
if (
  funcConsumers.results.length === 0 &&
  storageConsumers.results.length === 0 &&
  envConsumers.results.length === 0 &&
  eventConsumers.results.length === 0
) {
  out.push('- Внешних перекрёстных ссылок в других файлах не обнаружено.');
} else {
  for (const c of funcConsumers.results) {
    out.push(`- fn \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${formatConsumerHits(c)}`);
  }
  if (funcConsumers.truncatedSymbols > 0) {
    out.push(`- ... (+${funcConsumers.truncatedSymbols} more function/type symbols omitted)`);
  }
  for (const c of storageConsumers.results) {
    out.push(`- storage \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${formatConsumerHits(c)}`);
  }
  if (storageConsumers.truncatedSymbols > 0) {
    out.push(`- ... (+${storageConsumers.truncatedSymbols} more storage symbols omitted)`);
  }
  for (const c of envConsumers.results) {
    out.push(`- env \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${formatConsumerHits(c)}`);
  }
  if (envConsumers.truncatedSymbols > 0) {
    out.push(`- ... (+${envConsumers.truncatedSymbols} more env symbols omitted)`);
  }
  for (const c of eventConsumers.results) {
    out.push(`- event \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${formatConsumerHits(c)}`);
  }
  if (eventConsumers.truncatedSymbols > 0) {
    out.push(`- ... (+${eventConsumers.truncatedSymbols} more event symbols omitted)`);
  }
}

out.push('');
out.push('### 2. Целостность DOM / Контрактов');
if (missingDomIds.length === 0 && orphanedRemovedIds.length === 0 && orphanedDataAttrs.length === 0) {
  out.push('- Пропущенных/сиротских DOM-ID и data-* атрибутов не обнаружено.');
} else {
  for (const m of missingDomIds.slice(0, 10)) out.push(`- [CHECK] DOM-ID не найден в HTML/шаблонах: ${m}`);
  if (missingDomIds.length > 10) out.push(`- ... (+${missingDomIds.length - 10} more missing DOM-IDs)`);
  for (const o of orphanedRemovedIds.slice(0, 10)) out.push(`- [FAIL] Удалённый из разметки ID остался в коде: ${o}`);
  if (orphanedRemovedIds.length > 10) out.push(`- ... (+${orphanedRemovedIds.length - 10} more orphaned IDs)`);
  for (const d of orphanedDataAttrs.slice(0, 10)) out.push(`- [FAIL] Удалённый data-атрибут остался в коде: ${d}`);
  if (orphanedDataAttrs.length > 10) out.push(`- ... (+${orphanedDataAttrs.length - 10} more orphaned data-* attrs)`);
}

out.push('');
out.push('### 3. Симметрия жизненного цикла (State vs Reset/Clear)');
const affectedResets = resetFunctions.filter((r) => r.inAffectedFile);
if (affectedResets.length > 0) {
  const extra = affectedResets.length > 12 ? ` (+${affectedResets.length - 12} more)` : '';
  out.push(`- Функции сброса/очистки в затронутых файлах: ${affectedResets.slice(0, 12).map((r) => `${r.file}:${r.line} (${r.name})`).join(', ')}${extra}`);
}
if (stateResetWarnings.length === 0) {
  out.push('- Явных асимметричных полей состояния не подсвечено (проверить вручную по логике диффа).');
} else {
  for (const w of stateResetWarnings.slice(0, 10)) out.push(`- [CHECK] ${w}`);
  if (stateResetWarnings.length > 10) out.push(`- ... (+${stateResetWarnings.length - 10} more state reset warnings)`);
}

out.push('');
out.push('### 4. Радар рисков в добавленных строках (Risk Radar)');
if (riskHits.size === 0) {
  out.push('- Специфических паттернов риска не обнаружено.');
} else {
  for (const [, val] of riskHits.entries()) {
    const extra = val.total > val.locs.length ? ` ... (+${val.total - val.locs.length} more)` : '';
    out.push(`- ${val.label}: ${val.locs.join(', ')}${extra}`);
  }
}

const reportText = out.join('\n') + '\n';
if (outFileArg) {
  const resolvedOut = path.resolve(outFileArg);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, reportText, 'utf8');
}
process.stdout.write(reportText);
