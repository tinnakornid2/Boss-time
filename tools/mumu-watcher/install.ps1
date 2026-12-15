param([switch]$Uninstall, [switch]$Status)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Boss Tracker MuMu Watcher.lnk'
$secretFile = Join-Path $PSScriptRoot 'secret.dat'
$run = Join-Path $PSScriptRoot 'run.ps1'

function Stop-Watcher {
    # Only this program's own processes, matched by this folder's full path.
    foreach ($file in 'run.ps1', 'watcher.js') {
        $full = Join-Path $PSScriptRoot $file
        Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='node.exe'" |
            Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($full) } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
}

function Show-Status {
    $file = Join-Path $PSScriptRoot 'status.json'
    if (-not (Test-Path $file)) { Write-Host 'ยังไม่เคยทำงาน ให้เปิด Install.cmd ก่อน' -ForegroundColor Yellow; return }
    $s = Get-Content $file -Raw -Encoding UTF8 | ConvertFrom-Json
    $age = ((Get-Date) - (Get-Item $file).LastWriteTime).TotalSeconds
    if ($age -gt 90) { Write-Host 'โปรแกรม: ไม่ทำงาน ให้เปิด Install.cmd อีกครั้ง' -ForegroundColor Red }
    else { Write-Host 'โปรแกรม: ทำงานอยู่' -ForegroundColor Green }
    if ($s.mumu -eq 'connected') { Write-Host 'MuMu: เชื่อมต่อแล้ว' -ForegroundColor Green }
    else { Write-Host "MuMu: ยังไม่เชื่อมต่อ ($($s.mumu)) ให้เปิด MuMu" -ForegroundColor Yellow }
    if ($s.lastMaluk) { Write-Host "แจ้งเตือนมัลลุคล่าสุด: $(([datetime]$s.lastMaluk.at).ToLocalTime()) · $($s.lastMaluk.title) · $($s.lastMaluk.action)" }
    else { Write-Host 'แจ้งเตือนมัลลุคล่าสุด: ยังไม่มีตั้งแต่เปิดโปรแกรม' }
    if ($s.lastResult) {
        $color = 'Green'; if ($s.lastResult.problem) { $color = 'Red' }
        Write-Host "ผลการส่งล่าสุด: $(([datetime]$s.lastResult.at).ToLocalTime()) · $($s.lastResult.text)" -ForegroundColor $color
    }
}

if ($Status) { Show-Status; return }
if ($Uninstall) {
    Stop-Watcher
    Remove-Item $link, $secretFile -Force -ErrorAction SilentlyContinue
    Write-Host 'ปิดโปรแกรม เอาออกจากการเปิดอัตโนมัติ และลบรหัสลับแล้ว' -ForegroundColor Green
    return
}

$config = Get-Content (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { throw 'ไม่พบ Node.js ในเครื่อง' }
if (-not (Test-Path $config.adb)) { throw "ไม่พบ adb ของ MuMu: $($config.adb)" }

Write-Host 'วางรหัสลับของระบบแจ้งเตือน (ค่า x-rift-hook-secret) แล้วกด Enter'
Write-Host 'ดูได้ใน MuMu: MacroDroid > Macros > Maluk > HTTP Request > Header' -ForegroundColor DarkGray
$secure = Read-Host 'รหัสลับ' -AsSecureString
$plain = (New-Object System.Net.NetworkCredential('', $secure)).Password.Trim()
if (-not $plain) { throw 'ยังไม่ได้ใส่รหัสลับ' }

# boss_id -1 exists on no server, so this only checks the secret and never marks a rift.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$code = 0; $body = ''
try {
    $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri $config.url -ContentType 'application/json' -Headers @{ 'x-rift-hook-secret' = $plain } -Body '{"boss_id":-1}'
    $code = [int]$r.StatusCode; $body = $r.Content
} catch {
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode } else { throw 'ต่อเว็บไม่ได้ ลองใหม่อีกครั้ง' }
}
if ($code -eq 401) { throw 'รหัสลับไม่ถูกต้อง ยังไม่ได้ติดตั้ง' }
if ($code -ne 404 -and $code -ne 200) { throw "เว็บตอบ $code ลองใหม่อีกครั้ง" }
Write-Host 'รหัสลับถูกต้อง' -ForegroundColor Green
if ($body -match 'server_missing') { Write-Host 'เซิร์ฟที่เลือกไว้ไม่มีแล้ว: เลือกใหม่ในเว็บ ตั้งค่า > Rift' -ForegroundColor Yellow }
elseif ($body -match 'disabled') { Write-Host 'สวิตช์ในเว็บยังปิดอยู่: เปิดที่ ตั้งค่า > Rift' -ForegroundColor Yellow }

ConvertTo-SecureString $plain -AsPlainText -Force | ConvertFrom-SecureString | Set-Content $secretFile -Encoding Ascii
$plain = $null
Stop-Watcher
Remove-Item (Join-Path $PSScriptRoot 'status.json') -Force -ErrorAction SilentlyContinue
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$s.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$run`""
$s.WorkingDirectory = $PSScriptRoot
$s.WindowStyle = 7
$s.Save()
Start-Process $link
Write-Host 'ติดตั้งแล้ว โปรแกรมจะเปิดเองทุกครั้งที่เข้า Windows' -ForegroundColor Green
Start-Sleep -Seconds 12
Show-Status
