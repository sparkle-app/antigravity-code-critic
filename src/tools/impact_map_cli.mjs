#!/usr/bin/env node
/**
 * Universal, zero-dependency Code Impact & Blast-Radius Analyzer (`impact_map_cli.mjs`)
 * Parses a git diff and scans a repository directory to produce a deterministic IMPACT_REPORT:
 *   1. Noise-filtered changed files summary (skips lockfiles, binaries, generated datasets, version-only bumps)
 *   2. Blast Radius: callers/consumers across the repo for changed functions, exports, classes, keys, events, DOM IDs
 *   3. Lifecycle / Reset Symmetry: newly added state/storage keys vs reset/clear/cleanup/export functions
 *   4. DOM / Contract Integrity: added/removed HTML IDs or data-* attrs cross-checked against JS/TS/templates
 *   5. Risk Radar: deterministic pattern flags in added/modified lines (Top-Layer dialogs, number formatting, async/Worker, storage/security)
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
const rawDiff = fs.readFileSync(path.resolve(diffFileArg), 'utf8');

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.next', '__pycache__', 'pkg', 'vendor', 'samples', 'test_datasets', 'reports', 'prototypes']);
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.htm', '.vue', '.svelte', '.py', '.rs', '.go', '.java', '.css']);
const NOISE_PATH_RE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|VERSION|pkg\/.*\.(wasm|js|d\.ts)|assets\/samples\/.*\.(csv|xlsx|json))$/i;
const VERSION_BUMP_LINE_RE = /^[+-].*(\?v=\d+\.\d+|softwareVersion|name="version"|VERSION|__version__)/i;

// 1. Parse git diff into per-file hunks
function parseDiff(diffText) {
  const files = [];
  const chunks = diffText.split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const hdr = lines[0] || '';
    const m = hdr.match(/^a\/(.+?)\s+b\/(.+)$/);
    const filePath = m ? m[2] : 'unknown';
    const isBinary = lines.some((l) => l.startsWith('Binary files ') || l.startsWith('GIT binary patch'));
    const added = [];
    const removed = [];
    let curLine = 0;
    for (const l of lines) {
      const hm = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hm) {
        curLine = Number(hm[1]);
        continue;
      }
      if (l.startsWith('+++') || l.startsWith('---')) continue;
      if (l.startsWith('+')) {
        added.push({ line: curLine++, text: l.slice(1) });
      } else if (l.startsWith('-')) {
        removed.push({ text: l.slice(1) });
      } else if (curLine > 0 && !l.startsWith('\\')) {
        curLine++;
      }
    }
    const isNoisePath = isBinary || NOISE_PATH_RE.test(filePath);
    const nonVersionChanges =
      added.filter((a) => a.text.trim() && !VERSION_BUMP_LINE_RE.test('+' + a.text)).length +
      removed.filter((r) => r.text.trim() && !VERSION_BUMP_LINE_RE.test('-' + r.text)).length;
    const isVersionOnly = !isNoisePath && (added.length + removed.length > 0) && nonVersionChanges === 0;
    files.push({ filePath, isBinary, isNoisePath, isVersionOnly, added, removed });
  }
  return files;
}

// 2. Recursively collect repo code files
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
          out.push({ rel, full, content: fs.readFileSync(full, 'utf8') });
        }
      } catch {
        // skip unreadable
      }
    }
  }
  return out;
}

// 3. Extract symbols, keys, events, DOM IDs from diff
const STOP_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'const', 'let', 'var', 'function',
  'async', 'await', 'new', 'true', 'false', 'null', 'undefined', 'this', 'class', 'import',
  'export', 'from', 'default', 'render', 'init', 'main', 'test', 'get', 'set', 'add', 'map',
  'filter', 'reduce', 'forEach', 'length', 'value', 'text', 'data', 'item', 'list', 'type',
  'name', 'style', 'width', 'height', 'color', 'index', 'count', 'total', 'label', 'title'
]);

function extractSymbols(diffFiles) {
  const changedFuncs = new Map(); // name -> Set(file)
  const storageKeys = new Map();  // key -> Set(file)
  const eventNames = new Map();   // evt -> Set(file)
  const addedDomIds = new Set();
  const removedDomIds = new Set();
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
    const allLines = [...f.added.map((x) => x.text), ...f.removed.map((x) => x.text)];

    for (const text of allLines) {
      // Functions / methods / Rust fn / Python def
      for (const re of [
        /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w{2,})\s*\(/g,
        /\b(?:export\s+)?(?:const|let)\s+([A-Za-z_]\w{2,})\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g,
        /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w{2,})\s*[<(]/g,
        /\b(?:async\s+)?def\s+([A-Za-z_]\w{2,})\s*\(/g,
        /\bclass\s+([A-Za-z_]\w{2,})\b/g
      ]) {
        for (const m of text.matchAll(re)) addTo(changedFuncs, m[1], f.filePath);
      }
      // Storage / env keys
      for (const re of [
        /(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*['"`]([^'"`]{2,})['"`]/g,
        /(?:objectStore|createObjectStore)\(\s*['"`]([^'"`]{2,})['"`]/g,
        /process\.env\.([A-Z0-9_]{3,})/g,
        /os\.environ(?:\.get)?\(\s*['"`]([A-Z0-9_]{3,})['"`]/g
      ]) {
        for (const m of text.matchAll(re)) addTo(storageKeys, m[1], f.filePath);
      }
      // Custom events / message types
      for (const re of [
        /new\s+CustomEvent\(\s*['"`]([^'"`]{2,})['"`]/g,
        /addEventListener\(\s*['"`]([a-z][a-z0-9:_-]{3,})['"`]/g
      ]) {
        for (const m of text.matchAll(re)) {
          const ev = m[1];
          if (!/^(click|input|change|submit|keydown|keyup|focus|blur|scroll|resize|load|close|toggle|pointerdown|pointerup|pointerenter|pointerleave|mouseenter|mouseleave|mousedown|mouseup|beforematch)$/.test(ev)) {
            addTo(eventNames, ev, f.filePath);
          }
        }
      }
      // JS DOM ID references
      if (!isHtml) {
        for (const re of [
          /getElementById\(\s*['"`]([A-Za-z_][\w-]{2,})['"`]\s*\)/g,
          /querySelector(?:All)?\(\s*['"`]#([A-Za-z_][\w-]{2,})['"`]\s*\)/g
        ]) {
          for (const m of text.matchAll(re)) addTo(jsReferencedIds, m[1], f.filePath);
        }
      }
    }

    // Track added/removed HTML IDs & added state fields
    for (const a of f.added) {
      if (isHtml) {
        for (const m of a.text.matchAll(/\bid="([A-Za-z_][\w-]{2,})"/g)) addedDomIds.add(m[1]);
      } else {
        for (const m of a.text.matchAll(/\b(?:state|cfg|config|opts|settings|filters|mktState|biState)\.([A-Za-z_]\w{2,})\s*=/g)) {
          addTo(addedStateKeys, m[1], f.filePath);
        }
      }
    }
    for (const r of f.removed) {
      if (isHtml) {
        for (const m of r.text.matchAll(/\bid="([A-Za-z_][\w-]{2,})"/g)) removedDomIds.add(m[1]);
      }
    }
  }

  // Only truly removed IDs (not re-added in same diff)
  for (const id of addedDomIds) removedDomIds.delete(id);

  return { changedFuncs, storageKeys, eventNames, addedDomIds, removedDomIds, jsReferencedIds, addedStateKeys };
}

// 4. Scan repo for cross-file consumers, reset symmetry, DOM integrity, and Risk Radar
const diffFiles = parseDiff(rawDiff);
const activeDiffFiles = diffFiles.filter((f) => !f.isNoisePath && !f.isVersionOnly);
const noiseCount = diffFiles.filter((f) => f.isNoisePath).length;
const versionOnlyCount = diffFiles.filter((f) => f.isVersionOnly).length;
const repoFiles = walkRepo(repoDir);
const symbols = extractSymbols(diffFiles);

// Collect all HTML IDs in repo
const allHtmlIds = new Set();
for (const rf of repoFiles) {
  if (/\.html?$/i.test(rf.rel)) {
    for (const m of rf.content.matchAll(/\bid="([A-Za-z_][\w-]{2,})"/g)) allHtmlIds.add(m[1]);
  }
}

// Blast radius: find cross-file usages of changed functions / storage keys / events
function findConsumers(symbolMap, maxSymbols = 18) {
  const results = [];
  for (const [sym, originFiles] of symbolMap.entries()) {
    const re = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    const hits = [];
    for (const rf of repoFiles) {
      if (originFiles.has(rf.rel)) continue;
      const lines = rf.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hits.push(`${rf.rel}:${i + 1}`);
          if (hits.length >= 6) break;
        }
      }
      if (hits.length >= 12) break;
    }
    if (hits.length > 0) {
      results.push({ sym, origins: [...originFiles], hits });
    }
    if (results.length >= maxSymbols) break;
  }
  return results;
}

const funcConsumers = findConsumers(symbols.changedFuncs, 18);
const storageConsumers = findConsumers(symbols.storageKeys, 10);
const eventConsumers = findConsumers(symbols.eventNames, 10);

// DOM integrity checks
const missingDomIds = [];
for (const [id, originFiles] of symbols.jsReferencedIds.entries()) {
  if (!allHtmlIds.has(id) && allHtmlIds.size > 0) {
    missingDomIds.push(`${id} (referenced in ${[...originFiles].join(', ')})`);
  }
}
const orphanedRemovedIds = [];
for (const id of symbols.removedDomIds) {
  const re = new RegExp(`['"\`]#?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
  const hits = [];
  for (const rf of repoFiles) {
    if (/\.html?$/i.test(rf.rel)) continue;
    if (re.test(rf.content)) hits.push(rf.rel);
  }
  if (hits.length > 0) orphanedRemovedIds.push(`#${id} still referenced in: ${hits.join(', ')}`);
}

// Reset/Clear lifecycle symmetry check
const resetFunctions = [];
for (const rf of repoFiles) {
  if (!activeDiffFiles.some((f) => f.filePath === rf.rel)) continue;
  const lines = rf.content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/\b(?:async\s+)?(?:function\s+|(?:const|let)\s+)((?:reset|clear|cleanup|dispose|destroy|wipe|purge|default)[A-Za-z0-9_]*)\b/i);
    if (m) resetFunctions.push({ file: rf.rel, line: i + 1, name: m[1] });
  }
}

const stateResetWarnings = [];
for (const [key, origins] of symbols.addedStateKeys.entries()) {
  for (const origin of origins) {
    const rf = repoFiles.find((r) => r.rel === origin);
    if (!rf) continue;
    const resetsInFile = resetFunctions.filter((r) => r.file === origin);
    if (resetsInFile.length === 0) continue;
    // Check if key appears anywhere near a reset/clear block (rough heuristic: count occurrences)
    const count = (rf.content.match(new RegExp(`\\.${key}\\b`, 'g')) || []).length;
    if (count <= 2) {
      stateResetWarnings.push(`.${key} in ${origin} (only ${count} refs; check reset/clear funcs: ${resetsInFile.slice(0, 3).map((r) => `${r.name}:${r.line}`).join(', ')})`);
    }
  }
}

// Risk Radar in added lines
const RISK_PATTERNS = [
  { id: 'TOP_LAYER', label: 'Dialog/Top-Layer vs Toast/Popover', re: /\bshowModal\s*\(|toast|popover/i },
  { id: 'NUM_FORMAT', label: 'Number formatting (check year/NaN/null)', re: /toLocaleString|Intl\.NumberFormat|\.toFixed\(/ },
  { id: 'ASYNC_RACE', label: 'Async / Fetch / Worker (check race, abort, cleanup)', re: /\bnew\s+Worker\(|fetch\s*\(|Promise\.all|AbortController/ },
  { id: 'STORAGE_PRIVACY', label: 'Storage / External API (check RAM/Disk mode & legal/help sync)', re: /localStorage|sessionStorage|indexedDB|openDB|IDB/i },
  { id: 'DOM_SECURITY', label: 'DOM / HTML / Eval / CSV security', re: /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function)\b/ },
  { id: 'DIV_ZERO', label: 'Optional data / division / JSON parse', re: /JSON\.parse\(|Number\(|parseFloat\(/ }
];

const riskHits = new Map();
for (const f of activeDiffFiles) {
  if (/\.css$/i.test(f.filePath)) continue;
  for (const a of f.added) {
    for (const rp of RISK_PATTERNS) {
      if (rp.re.test(a.text)) {
        if (!riskHits.has(rp.id)) riskHits.set(rp.id, { label: rp.label, locs: [] });
        const entry = riskHits.get(rp.id);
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

out.push('');
out.push('### 1. Blast Radius (внешние потребители изменённых функций/ключей/событий)');
if (funcConsumers.length === 0 && storageConsumers.length === 0 && eventConsumers.length === 0) {
  out.push('- Внешних перекрёстных ссылок в других файлах не обнаружено.');
} else {
  for (const c of funcConsumers) {
    out.push(`- fn \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${c.hits.join(', ')}`);
  }
  for (const c of storageConsumers) {
    out.push(`- storage/env \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${c.hits.join(', ')}`);
  }
  for (const c of eventConsumers) {
    out.push(`- event \`${c.sym}\` (изменён в ${c.origins.join(', ')}) → используется в: ${c.hits.join(', ')}`);
  }
}

out.push('');
out.push('### 2. Целостность DOM / Контрактов');
if (missingDomIds.length === 0 && orphanedRemovedIds.length === 0) {
  out.push('- Пропущенных/сиротских DOM-ID не обнаружено.');
} else {
  for (const m of missingDomIds.slice(0, 10)) out.push(`- [CHECK] DOM-ID не найден в HTML: ${m}`);
  for (const o of orphanedRemovedIds.slice(0, 10)) out.push(`- [FAIL] Удалённый из HTML ID остался в коде: ${o}`);
}

out.push('');
out.push('### 3. Симметрия жизненного цикла (State vs Reset/Clear)');
if (resetFunctions.length > 0) {
  out.push(`- Функции сброса/очистки в затронутых файлах: ${resetFunctions.slice(0, 12).map((r) => `${r.file}:${r.line} (${r.name})`).join(', ')}`);
}
if (stateResetWarnings.length === 0) {
  out.push('- Явных асимметричных полей состояния не подсвечено (проверить вручную по логике диффа).');
} else {
  for (const w of stateResetWarnings.slice(0, 10)) out.push(`- [CHECK] ${w}`);
}

out.push('');
out.push('### 4. Радар рисков в добавленных строках (Risk Radar)');
if (riskHits.size === 0) {
  out.push('- Специфических паттернов риска не обнаружено.');
} else {
  for (const [, val] of riskHits.entries()) {
    out.push(`- ${val.label}: ${val.locs.join(', ')}`);
  }
}

const reportText = out.join('\n') + '\n';
if (outFileArg) {
  fs.writeFileSync(path.resolve(outFileArg), reportText, 'utf8');
}
process.stdout.write(reportText);
