# Gets the latest version from GitHub, builds it and restarts the server.
#
#   powershell -ExecutionPolicy Bypass -File deploy\update.ps1
#
# Everything slow or risky happens while the old version keeps running; the site is away only for
# the restart itself (some seconds). If a step fails before that, nothing changed for the visitors.
. "$PSScriptRoot\common.ps1"
Assert-Admin
Set-Location $Root
$web   = Join-Path $Root 'web'
$stage = Join-Path $Root '.update'
$before = (& git rev-parse --short HEAD)

Say 'Getting the latest version'
Run git @('pull', '--ff-only')
Ok "from $before to $(& git rev-parse --short HEAD)"

Say 'Building the web page (the site keeps running)'
if (-not (Test-PackagesCurrent $web)) { Install-Packages $web }
Run npm @('--prefix', 'web', 'run', 'build', '--', '--outDir', 'dist-new', '--emptyOutDir')

$newPackages = -not (Test-PackagesCurrent $Root)
if ($newPackages) {
    # the running server holds files in node_modules open: install beside it and swap later
    Say 'Installing the server packages beside the running ones'
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage | Out-Null
    Copy-Item (Join-Path $Root 'package.json'), (Join-Path $Root 'package-lock.json') $stage
    Install-Packages $stage
}

Say 'Restarting'
try {
    Stop-Server
    if ($newPackages) { Switch-Folder (Join-Path $stage 'node_modules') (Join-Path $Root 'node_modules') }
    Switch-Folder (Join-Path $web 'dist-new') (Join-Path $web 'dist')
    Run icacls @($Root, '/grant', "*${SidNetworkService}:(OI)(CI)RX") | Out-Null
} finally {
    # whatever happened: the site never stays down
    Start-Server
}
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue }
if (Test-Health) { Ok 'server is up' } else {
    Show-LogTail
    Warn "To go back to the version before: git reset --hard $before, then deploy\install.ps1"
    Fail 'the server did not answer: see the log above'
}
