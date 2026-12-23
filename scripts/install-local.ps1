# 快速编译并覆盖本机已安装的程序（不生成安装包）。首次安装请先运行安装包。
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)
$env:Path += ";$env:USERPROFILE\.cargo\bin"
$dir = "$env:LOCALAPPDATA\Penguin Mail"
if (-not (Test-Path $dir)) { throw '本机还没安装过，请先运行一次安装包' }

$ErrorActionPreference = 'Continue'   # cargo 把进度写到 stderr
npx tauri build --no-bundle -- --profile fast
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$ErrorActionPreference = 'Stop'

Get-Process penguin-mail -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 1
Copy-Item 'src-tauri\target\fast\penguin-mail.exe' "$dir\penguin-mail.exe" -Force
Start-Process "$dir\penguin-mail.exe" -WorkingDirectory $dir
Write-Host '已更新并启动'