# Started hidden at sign-in by the shortcut Install.cmd makes. Decrypts the secret (only this
# Windows user can) and keeps the watcher running.
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe).Source
while ($true) {
    $secure = Get-Content (Join-Path $PSScriptRoot 'secret.dat') | ConvertTo-SecureString
    $env:RIFT_HOOK_SECRET = (New-Object System.Net.NetworkCredential('', $secure)).Password
    & $node (Join-Path $PSScriptRoot 'watcher.js')
    $code = $LASTEXITCODE
    $env:RIFT_HOOK_SECRET = $null
    if ($code -eq 3) { exit }   # already running
    Start-Sleep -Seconds 15
}
