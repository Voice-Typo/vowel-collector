# 수집 서버 + 터널을 백그라운드로 띄운다.
#
#   .\scripts\start_collector.ps1
#
# 창을 띄우지 않고 실행하므로 실수로 닫을 일이 없다. 로그는 logs\ 아래에 쌓이고,
# 참가자 링크는 logs\current_link.txt 에 저장된다.
#
# 끄려면  .\scripts\stop_collector.ps1

param(
    [string]$AccessCode    = "soridt2026",
    [string]$AdminToken    = "m83nzxkayfqesopdwci752tu",
    [string]$AllowedOrigin = "https://eunyyda.github.io",
    [string]$GhUser        = "eunyyda",
    [string]$GhRepo        = "vowel-collector",
    [string]$DataDir       = ".\data"
)

$ErrorActionPreference = "Stop"

# 스크립트 위치 기준으로 프로젝트 루트를 잡는다 (어디서 실행하든 동작하도록).
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logs = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

$python = Join-Path $root ".venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    Write-Host "오류: .venv 가 없습니다. 먼저 아래를 실행하십시오." -ForegroundColor Red
    Write-Host "  python -m venv .venv"
    Write-Host "  .\.venv\Scripts\pip install -r requirements.txt"
    exit 1
}

# ── 이미 떠 있으면 먼저 정리한다 ──
$busy = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    Write-Host "8000 포트를 쓰던 프로세스를 정리합니다..." -ForegroundColor Yellow
    Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 1
}
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force

# ── 1. 업로드 서버 ──
$env:ACCESS_CODE    = $AccessCode
$env:ADMIN_TOKEN    = $AdminToken
$env:ALLOWED_ORIGIN = $AllowedOrigin

$server = Start-Process -FilePath $python `
    -ArgumentList "server.py", "--data-dir", $DataDir `
    -WorkingDirectory $root `
    -RedirectStandardOutput (Join-Path $logs "server.log") `
    -RedirectStandardError  (Join-Path $logs "server.err") `
    -WindowStyle Hidden -PassThru

Start-Sleep -Seconds 3
if ($server.HasExited) {
    Write-Host "서버가 바로 종료됐습니다. logs\server.err 를 확인하십시오." -ForegroundColor Red
    Get-Content (Join-Path $logs "server.err") -Tail 20
    exit 1
}
Write-Host "서버 시작 (PID $($server.Id))" -ForegroundColor Green

# ── 2. 터널 ──
$tunnelLog = Join-Path $logs "tunnel.log"
Remove-Item $tunnelLog -ErrorAction SilentlyContinue

$tunnel = Start-Process -FilePath "cloudflared" `
    -ArgumentList "tunnel", "--url", "http://localhost:8000", "--logfile", $tunnelLog `
    -WindowStyle Hidden -PassThru

# 주소가 로그에 찍힐 때까지 최대 40초 기다린다.
$url = $null
foreach ($i in 1..40) {
    Start-Sleep -Seconds 1
    if (Test-Path $tunnelLog) {
        $match = Select-String -Path $tunnelLog -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" |
                 Select-Object -First 1
        if ($match) {
            $url = $match.Matches[0].Value
            break
        }
    }
}

if (-not $url) {
    Write-Host "터널 주소를 찾지 못했습니다. logs\tunnel.log 를 확인하십시오." -ForegroundColor Red
    exit 1
}
Write-Host "터널 시작 (PID $($tunnel.Id))" -ForegroundColor Green

# ── 3. 링크 저장 ──
$link  = "https://$GhUser.github.io/$GhRepo/?api=$url&code=$AccessCode"
$admin = "$url/admin?token=$AdminToken"

@"
참가자 링크
$link

팀원 관리자 링크
$admin

내 관리자 페이지
http://127.0.0.1:8000/admin

생성 시각 $(Get-Date -Format 'yyyy-MM-dd HH:mm')
"@ | Set-Content -Path (Join-Path $logs "current_link.txt") -Encoding UTF8

# PID 를 남겨 stop 스크립트가 정확히 그 프로세스만 끄도록 한다.
"$($server.Id) $($tunnel.Id)" | Set-Content (Join-Path $logs "pids.txt")

Write-Host ""
Write-Host "── 참가자 링크 ─────────────────────────────" -ForegroundColor Cyan
Write-Host $link
Write-Host ""
Write-Host "── 팀원 관리자 링크 ────────────────────────" -ForegroundColor Cyan
Write-Host $admin
Write-Host ""
Write-Host "내 관리자 페이지 : http://127.0.0.1:8000/admin"
Write-Host "링크 다시 보기   : logs\current_link.txt"
Write-Host "종료             : .\scripts\stop_collector.ps1"
Write-Host ""
Write-Host "이 창은 닫아도 됩니다. 서버와 터널은 계속 돕니다." -ForegroundColor Green
