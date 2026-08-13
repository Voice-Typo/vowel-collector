# 백그라운드로 돌던 수집 서버와 터널을 끈다.
#
#   .\scripts\stop_collector.ps1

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
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force

Write-Host "서버와 터널을 종료했습니다." -ForegroundColor Green
Write-Host "수집된 데이터는 data\ 에 그대로 남아 있습니다."
