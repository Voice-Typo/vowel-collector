# 백그라운드로 돌던 수집 서버와 터널을 끈다.
#
#   .\scripts\stop_collector.ps1
#
# 이 파일도 "BOM 붙은 UTF-8"로 저장할 것.

param([switch]$Quiet)

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$pidFile = Join-Path $root "logs\pids.txt"
if (Test-Path $pidFile) {
    foreach ($id in (Get-Content $pidFile) -split '\s+') {
        if ($id) {
            Get-Process -Id $id -ErrorAction SilentlyContinue | Stop-Process -Force
        }
    }
    Remove-Item $pidFile
}

# 혹시 남아 있는 것까지 정리한다 (PID 파일이 없거나 재부팅 후 등).
$busy = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force
}

# 터널은 python scripts\tunnel.py 로 돈다. 예전 스크립트는 cloudflared 만 죽여서
# ngrok 터널이 살아남았다 (2026-08-30 수정). 명령줄로 찾아 확실히 끈다.
Get-CimInstance Win32_Process -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'tunnel\.py' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# 옛 설치 흔적까지 (지금은 쓰지 않지만 남아 있으면 포트를 물고 있다).
Get-Process ngrok -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force

if (-not $Quiet) {
    Write-Host "서버와 터널을 종료했습니다." -ForegroundColor Green
    Write-Host "수집된 데이터는 data\ 에 그대로 남아 있습니다."
}
