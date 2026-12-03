# Gets the latest version from GitHub, rebuilds and restarts the server.
#
#   powershell -ExecutionPolicy Bypass -File deploy\update.ps1
. "$PSScriptRoot\common.ps1"
Assert-Admin
Set-Location $Root

Say 'Getting the latest version'
Run git @('pull', '--ff-only')
Say 'Installing packages and building'
Run npm @('ci', '--no-audit', '--no-fund')
Run npm @('--prefix', 'web', 'ci', '--no-audit', '--no-fund')
Run npm @('run', 'build:web')
Run icacls @($Root, '/grant', "*${SidNetworkService}:(OI)(CI)RX") | Out-Null

Say 'Restarting'
Stop-Server
Start-ScheduledTask -TaskName $TaskName
if (Test-Health) { Ok 'server is up' } else { Show-LogTail; Fail 'the server did not answer: see the log above' }
