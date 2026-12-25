$Local = ($args -contains '-Local') -or ($args -contains '--local') -or ($env:AC_LOCAL -eq '1')

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RepoBase = if ($env:AC_REPO_BASE) { $env:AC_REPO_BASE } else { 'https://raw.githubusercontent.com/sparkle-app/antigravity-code-critic/main/src' }

if ($Local) {
    $BaseDir   = Join-Path (Get-Location).Path '.agent'
    $AgentsDir = Join-Path $BaseDir 'agents'
    $RulesDir  = Join-Path $BaseDir 'rules'
    $ToolsDir  = Join-Path $BaseDir 'tools'
    $ScopeName = "локально в проект ($BaseDir)"
} else {
    $HomeDir   = $env:USERPROFILE
    $AgentsDir = Join-Path $HomeDir '.gemini\config\agents'
    $RulesDir  = Join-Path $HomeDir '.gemini\config\rules'
    $ToolsDir  = Join-Path $HomeDir '.gemini\antigravity\tools'
    $ScopeName = "глобально ($HomeDir\.gemini)"
}

New-Item -ItemType Directory -Force -Path $AgentsDir, $RulesDir, $ToolsDir | Out-Null

$AgentPath     = Join-Path $AgentsDir 'code-critic-subagent.md'
$RulePath      = Join-Path $RulesDir  'code-critic-subagent-rule.md'
$ImpactCliPath = Join-Path $ToolsDir  'impact_map_cli.mjs'

$wc = New-Object System.Net.WebClient
$wc.Encoding = [System.Text.Encoding]::UTF8

try {
    $wc.DownloadFile("$RepoBase/agents/code-critic-subagent.md", $AgentPath)
    $wc.DownloadFile("$RepoBase/tools/impact_map_cli.mjs", $ImpactCliPath)

    $cliNormalized = if ($Local) { '.agent/tools/impact_map_cli.mjs' } else { $ImpactCliPath -replace '\\', '/' }
    $ruleContent = $wc.DownloadString("$RepoBase/rules/code-critic-subagent-rule.md")
    $ruleContent = $ruleContent.Replace('{{IMPACT_CLI_PATH}}', $cliNormalized)

    [System.IO.File]::WriteAllText($RulePath, $ruleContent, (New-Object System.Text.UTF8Encoding($false)))
} finally {
    $wc.Dispose()
}

Write-Host "Code Critic установлен ${ScopeName}:" -ForegroundColor Green
Write-Host "  Субагент          : $AgentPath"
Write-Host "  Правило           : $RulePath"
Write-Host "  CLI-анализатор    : $ImpactCliPath"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "Внимание: Node.js не найден в PATH. Для автоматического расчёта IMPACT_REPORT установите Node.js 18+." -ForegroundColor Yellow
}
