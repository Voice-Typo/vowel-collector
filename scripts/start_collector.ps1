# 수집 서버 + ngrok 터널을 백그라운드로 띄운다.
#
#   .\scripts\start_collector.ps1
#
# 창을 만들지 않으므로 실수로 닫을 일이 없다. 로그는 logs\ 아래에 쌓인다.
# 끄려면  .\scripts\stop_collector.ps1
#
# 이 파일은 반드시 "BOM 붙은 UTF-8"로 저장할 것. BOM 이 없으면 Windows
# PowerShell 5.1 이 한글 주석과 출력 문자열을 깨뜨린다.

param(
    [string]$AccessCode    = "soridt2026",
    [string]$AdminToken    = "m83nzxkayfqesopdwci752tu",
    [string]$AllowedOrigin = "https://voice-typo.github.io",
    [string]$Domain        = "dreamless-unaired-boxcar.ngrok-free.dev",
    [string]$GhUser        = "eunyyda",
    [string]$GhRepo        = "vowel-collector",
    [string]$DataDir       = ".\data"
)

$ErrorActionPreference = "Stop"

# 스크립트 위치 기준으로 프로젝트 루트를 잡는다(어느 폴더에서 실행하든 동작하도록).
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

# 터널은 ngrok.exe 가 아니라 파이썬 패키지(scripts\tunnel.py)로 연다.
# ngrok.exe 는 Windows SAC 가 평판 불량으로 차단해서 설치를 포기했다.
$tunnelScript = Join-Path $root "scripts\tunnel.py"
if (-not (Test-Path $tunnelScript)) {
    Write-Host "오류: scripts\tunnel.py 가 없습니다." -ForegroundColor Red
    exit 1
}
if (-not $env:NGROK_AUTHTOKEN) {
    Write-Host "오류: NGROK_AUTHTOKEN 환경변수가 없습니다 (ERR_NGROK_4018)." -ForegroundColor Red
    Write-Host '  setx NGROK_AUTHTOKEN "<토큰>"  실행 후 터미널을 새로 여십시오.'
    exit 1
}

# ── 이미 떠 있으면 먼저 정리한다 ──
$busy = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    Write-Host "8000 포트를 쓰던 프로세스를 정리합니다..." -ForegroundColor Yellow
    Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 1
}
& (Join-Path $PSScriptRoot "stop_collector.ps1") -Quiet -ErrorAction SilentlyContinue | Out-Null

# ── 1. 업로드 서버 ──
# 세 환경변수가 모두 필요하다. 빠뜨리면 각각 기동 실패 · 대시보드 차단 · 업로드 CORS 차단.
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
# 도메인이 고정이라 주소를 로그에서 찾을 필요가 없다.
$tunnel = Start-Process -FilePath $python `
    -ArgumentList $tunnelScript, "--port", "8000", "--domain", $Domain `
    -WorkingDirectory $root `
    -RedirectStandardOutput (Join-Path $logs "tunnel.log") `
    -RedirectStandardError  (Join-Path $logs "tunnel.err") `
    -WindowStyle Hidden -PassThru

# 실제로 연결됐는지 확인한다 — 도메인이 고정이어도 인증 실패·중복 실행으로 죽을 수 있다.
$ok = $false
foreach ($i in 1..20) {
    Start-Sleep -Seconds 1
    if ($tunnel.HasExited) { break }
    try {
        $res = Invoke-WebRequest "https://$Domain/api/status" -Headers @{ "ngrok-skip-browser-warning" = "1" } `
            -TimeoutSec 5 -UseBasicParsing
        if ($res.Content -match '"ok":true') { $ok = $true; break }
    } catch { }
}

if (-not $ok) {
    Write-Host "터널 연결을 확인하지 못했습니다. logs\tunnel.err 를 확인하십시오." -ForegroundColor Red
    foreach ($f in @("tunnel.err", "tunnel.log")) {
        $p = Join-Path $logs $f
        if (Test-Path $p) { Write-Host "--- $f"; Get-Content $p -Tail 15 }
    }
    exit 1
}
Write-Host "터널 연결 확인 (PID $($tunnel.Id))" -ForegroundColor Green

# PID 를 남겨 stop 스크립트가 그 프로세스만 정확히 끄도록 한다.
"$($server.Id) $($tunnel.Id)" | Set-Content (Join-Path $logs "pids.txt")

$link  = "https://$GhUser.github.io/$GhRepo/?api=https://$Domain&code=$AccessCode"
$admin = "https://$Domain/admin?token=$AdminToken"

Write-Host ""
Write-Host "── 참가자 링크 ─────────────────────────────" -ForegroundColor Cyan
Write-Host $link
Write-Host ""
Write-Host "── 팀원 관리자 링크 ────────────────────────" -ForegroundColor Cyan
Write-Host $admin
Write-Host ""
Write-Host "내 관리자 페이지 : http://127.0.0.1:8000/admin"
Write-Host "상태 확인        : https://$Domain/api/status"
Write-Host "종료             : .\scripts\stop_collector.ps1"
Write-Host ""
Write-Host "이 창은 닫아도 됩니다. 서버와 터널은 계속 돕니다." -ForegroundColor Green
