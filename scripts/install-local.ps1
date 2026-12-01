<#
.SYNOPSIS
  检查或将当前本地构建的 dsh-rednote-agent 安装到指定的 DeepSeek Harness profile（默认仅检查，不修改）。

.EXAMPLE
  # 仅检查当前构建与目标 profile 状态
  .\scripts\install-local.ps1 -Profile web

  # 确认无误并完全退出 DSH 后，执行安装到 web profile
  .\scripts\install-local.ps1 -Profile web -Install
#>
param(
  [ValidateSet('web', 'desktop', 'headless')]
  [string]$Profile = 'web',
  [switch]$Install
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DistServer = Join-Path $RepoRoot 'dist\index.js'
$DistClient = Join-Path $RepoRoot 'dist\client.js'
$PatchFile = Join-Path $RepoRoot 'cordis.patch.yml'

Write-Host "=== dsh-rednote-agent 本地安装检查 ===" -ForegroundColor Cyan
Write-Host "项目目录: $RepoRoot"
Write-Host "目标 Profile: $Profile"

if (-not (Test-Path $DistServer) -or -not (Test-Path $DistClient)) {
  Write-Host "[WARN] 尚未构建 dist 产物，请先运行: npm run build" -ForegroundColor Yellow
  exit 1
}
if (-not (Test-Path $PatchFile)) {
  Write-Host "[FAIL] 缺少 cordis.patch.yml" -ForegroundColor Red
  exit 1
}

$dshCmd = Get-Command dsh -ErrorAction SilentlyContinue
if (-not $dshCmd) {
  Write-Host "[FAIL] 未在 PATH 中找到 dsh 命令，请先安装 DeepSeek Harness。" -ForegroundColor Red
  exit 1
}

Write-Host "[OK] 检测到 DSH CLI: $($dshCmd.Source)" -ForegroundColor Green
Write-Host "[OK] 已就绪产物: dist/index.js, dist/client.js, cordis.patch.yml" -ForegroundColor Green

if ($Profile -eq 'desktop') {
  Write-Host "[NOTE] Desktop profile 由 Electron 管理；请确保已完全退出 DeepSeek Harness Desktop，再安装或直接在「应用 → 插件」中添加本地包路径。" -ForegroundColor Yellow
}

if (-not $Install) {
  Write-Host "`n当前为只读检查模式，未改动任何 DSH 配置。"
  Write-Host "如需安装到 '$Profile' profile，请追加 -Install 参数：" -ForegroundColor Cyan
  Write-Host "  .\scripts\install-local.ps1 -Profile $Profile -Install"
  exit 0
}

Write-Host "`n正在执行: dsh plugin --profile $Profile add $RepoRoot" -ForegroundColor Cyan
& dsh plugin --profile $Profile add $RepoRoot
Write-Host "`n安装完成！请完全退出并重新启动 DeepSeek Harness，然后进入「设置 → 小红书工作台」。" -ForegroundColor Green
