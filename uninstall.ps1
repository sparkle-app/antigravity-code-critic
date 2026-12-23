$Local = ($args -contains '-Local') -or ($args -contains '--local') -or ($env:AC_LOCAL -eq '1')

$ErrorActionPreference = 'Stop'

if ($Local) {
    $BaseDir = Join-Path (Get-Location).Path '.agent'
    $Files = @(
        (Join-Path $BaseDir 'agents\code-critic-subagent.md'),
        (Join-Path $BaseDir 'rules\code-critic-subagent-rule.md'),
        (Join-Path $BaseDir 'tools\impact_map_cli.mjs')
    )
} else {
    $HomeDir = $env:USERPROFILE
    $Files = @(
        (Join-Path $HomeDir '.gemini\config\agents\code-critic-subagent.md'),
        (Join-Path $HomeDir '.gemini\config\rules\code-critic-subagent-rule.md'),
        (Join-Path $HomeDir '.gemini\antigravity\tools\impact_map_cli.mjs')
    )
}

foreach ($f in $Files) {
    if (Test-Path $f) {
        Remove-Item -Force $f
        Write-Host "Удалён: $f" -ForegroundColor Yellow
    } else {
        Write-Host "Не найден (пропущен): $f" -ForegroundColor DarkGray
    }
}

Write-Host "Удаление Code Critic завершено." -ForegroundColor Green
