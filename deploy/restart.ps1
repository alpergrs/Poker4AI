# Restarts the server, e.g. after a change in .env. Nothing is downloaded or built.
#
#   powershell -ExecutionPolicy Bypass -File deploy\restart.ps1
. "$PSScriptRoot\common.ps1"
Assert-Admin
Say 'Restarting'
try { Stop-Server } finally { Start-Server }
if (Test-Health) { Ok 'server is up' } else { Show-LogTail; Fail 'the server did not answer: see the log above' }
