# Gets the latest version from GitHub, rebuilds and restarts the server.
#
#   powershell -ExecutionPolicy Bypass -File deploy\update.ps1
. "$PSScriptRoot\common.ps1"
Assert-Admin
Set-Location $Root

Say 'Getting the latest version'
Run git @('pull', '--ff-only')
# the running server holds node_modules\@esbuild\...\esbuild.exe open, and npm ci must delete it:
# stop the server first (the site is down while this builds)
Say 'Stopping the server'
Stop-Server

Say 'Installing packages and building'
Run npm @('ci', '--no-audit', '--no-fund')
Run npm @('--prefix', 'web', 'ci', '--no-audit', '--no-fund')
Run npm @('run', 'build:web')
Run icacls @($Root, '/grant', "*${SidNetworkService}:(OI)(CI)RX") | Out-Null

Say 'Starting'
Start-ScheduledTask -TaskName $TaskName
if (Test-Health) { Ok 'server is up' } else { Show-LogTail; Fail 'the server did not answer: see the log above' }
