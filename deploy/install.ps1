# Installs Poker4AI on this Windows machine and keeps it running.
#
#   powershell -ExecutionPolicy Bypass -File deploy\install.ps1
#
# Run it as administrator from the project folder (a git clone). Safe to run again:
# it keeps an existing .env and data, and replaces the scheduled task.
. "$PSScriptRoot\common.ps1"
Assert-Admin
Set-Location $Root

# ---------------------------------------------------------------- 1. prerequisites
Say 'Checking Node.js and Git'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail 'Node.js is not installed. Install the LTS version from https://nodejs.org (it must be 22.13 or newer), then open a new PowerShell and run this again.' }
$ver = (& node --version).TrimStart('v')
$parts = $ver.Split('.') | ForEach-Object { [int]$_ }
if ($parts[0] -lt 22 -or ($parts[0] -eq 22 -and $parts[1] -lt 13)) { Fail "Node.js $ver is too old: 22.13 or newer is needed." }
Ok "Node.js $ver at $($node.Source)"
if ($node.Source -like "$env:USERPROFILE*") {
    Warn 'Node.js is installed for your user only. The service account cannot use it: install Node.js for all users (the normal installer from nodejs.org does that).'
    Fail 'Node.js must be installed for all users.'
}
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Warn 'Git is not installed: updates with deploy\update.ps1 will not work until it is.' } else { Ok 'Git found' }

# ---------------------------------------------------------------- 2. settings (.env)
Say 'Settings (.env)'
if (Test-Path $EnvFile) {
    Ok '.env exists, keeping it'
} else {
    Copy-Item (Join-Path $Root '.env.example') $EnvFile
    $lines = Get-Content $EnvFile

    $port = Read-Host 'Local port for the server [8080]'
    if (-not $port) { $port = '8080' }
    while (-not ($port -match '^\d+$') -or (Test-PortInUse ([int]$port))) {
        if ($port -match '^\d+$') { Warn "Port $port is already in use by another program on this machine." } else { Warn 'Please type a number.' }
        $port = Read-Host 'Another port'
    }
    $lines = $lines -replace '^PORT=.*$', "PORT=$port"

    $tunnel = (Read-Host 'Will it be published through a Cloudflare Tunnel at https://poker.siberofis.com? (Y/n)')
    if ($tunnel -notmatch '^[nN]') {
        $publicUrl = Read-Host 'Public address [https://poker.siberofis.com]'
        if (-not $publicUrl) { $publicUrl = 'https://poker.siberofis.com' }
        $lines = $lines -replace '^PUBLIC_URL=.*$', "PUBLIC_URL=$publicUrl"
        $lines += 'HOST=127.0.0.1'
        $lines += 'TRUST_PROXY=1'
        Warn "The tunnel's public hostname must point to http://localhost:$port"
    } else {
        $lines = $lines -replace '^PUBLIC_URL=.*$', "PUBLIC_URL=http://localhost:$port"
    }
    $admins = Read-Host 'Admin email address(es), comma separated'
    $lines = $lines -replace '^ADMIN_EMAILS=.*$', "ADMIN_EMAILS=$admins"
    $secure = Read-Host 'Password of the mailbox ai-poker@siberofis.com (input hidden)' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    # in quotes: a # would start a comment otherwise
    $q = if (-not $plain.Contains("'")) { "'" } elseif (-not $plain.Contains('"')) { '"' } else { '`' }
    $lines = $lines | ForEach-Object { if ($_ -match '^SMTP_PASS=') { "SMTP_PASS=$q$plain$q" } else { $_ } }
    # UTF-8 without a byte order mark, which would spoil the first line
    [IO.File]::WriteAllLines($EnvFile, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
    $plain = $null
    Ok '.env written (check the mail settings afterwards: npm run mail:test -- you@example.com)'
}
# only administrators, SYSTEM and the service account may read .env (it holds the mail password)
Run icacls @($EnvFile, '/inheritance:r', '/grant:r', "*${SidAdmins}:F", "*${SidSystem}:F", "*${SidNetworkService}:R") | Out-Null
Ok '.env readable only by administrators and the service'

# ---------------------------------------------------------------- 3. packages and build
Say 'Installing packages and building the web page (takes a minute)'
# a server that is running already holds files in node_modules open: it pauses for this
$installed = [bool](Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
$ready = $false
try {
    if ($installed) { Stop-Server }
    Install-Packages $Root
    Install-Packages (Join-Path $Root 'web')
    Run npm @('run', 'build:web')
    $ready = $true
} finally {
    if (-not $ready -and $installed) { Warn 'something went wrong: starting the server again as it was'; Start-Server }
}
Ok 'built'

# ---------------------------------------------------------------- 4. folders and permissions
Say 'Folders and permissions'
foreach ($d in 'data', 'logs') { New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null }
# the service account reads the program and writes only to data\ and logs\
Run icacls @($Root, '/grant', "*${SidNetworkService}:(OI)(CI)RX") | Out-Null
foreach ($d in 'data', 'logs') { Run icacls @((Join-Path $Root $d), '/grant', "*${SidNetworkService}:(OI)(CI)M") | Out-Null }
# node resolves the real path of the program at start-up (lstat on every parent folder):
# the service account needs to read the attributes of each parent, without seeing its contents
# (Windows re-checks inheritance in the whole tree below: slow on a big folder, but harmless)
$parent = Split-Path -Parent $Root
while ($parent -and (Split-Path -Parent $parent)) {
    $has = (Get-Acl $parent).Access | Where-Object {
        $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $SidNetworkService -and
        ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadAttributes)
    }
    if (-not $has) {
        Say "Letting the service account see $parent (can take a while)"
        Run icacls @($parent, '/grant', "*${SidNetworkService}:(RA)") | Out-Null
    }
    $parent = Split-Path -Parent $parent
}
Ok 'Network Service can read the program and write data\ and logs\'

# ---------------------------------------------------------------- 5. the service (scheduled task)
Say "Scheduled task '$TaskName' (starts with Windows, runs as Network Service)"
Stop-Server
$port = Get-Port
if (Test-PortInUse $port) {
    Fail "Port $port is in use by another program. Close it (a server started with npm start?) or set another PORT in .env, then run this again."
}
$action    = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$Root\deploy\run-server.cmd`"" -WorkingDirectory $Root
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId (Get-AccountName $SidNetworkService) -LogonType ServiceAccount -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Poker4AI server (deploy\run-server.cmd)' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
if (Test-Health) { Ok "server is up on port $port" } else { Show-LogTail; Fail 'the server did not answer: see the log above' }

# ---------------------------------------------------------------- 6. Cloudflare Tunnel (optional)
Say "Cloudflare Tunnel (Windows service '$TunnelService')"
if (Get-Service -Name $TunnelService -ErrorAction SilentlyContinue) {
    Ok "service '$TunnelService' already installed"
} else {
    Write-Host '    If the public hostname was added to a tunnel that already runs on this machine, answer N and put'
    Write-Host '    TUNNEL_SERVICE=<name of that Windows service> into .env instead.'
    $answer = Read-Host "Install the Cloudflare Tunnel service now? You need the token of a tunnel whose public hostname points to http://localhost:$port (y/N)"
    if ($answer -match '^[yY]') {
        $exe = Get-CloudflaredExe
        if ($exe) {
            Ok "cloudflared found: $exe"
        } else {
            Say 'Downloading and installing cloudflared'
            $msi = Join-Path $env:TEMP 'cloudflared-windows-amd64.msi'
            Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.msi' -OutFile $msi
            $p = Start-Process msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qn') -Wait -PassThru
            if ($p.ExitCode -ne 0) { Fail "cloudflared installer failed (exit code $($p.ExitCode))" }
            $exe = Get-CloudflaredExe
            if (-not $exe) { Fail 'cloudflared.exe not found after installing' }
        }
        $tok = Read-Host 'Tunnel token (input hidden)' -AsSecureString
        $plainTok = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($tok))
        if (-not $plainTok) { Fail 'no token given' }
        # Same service definition as "cloudflared service install" creates, under our own name.
        New-Service -Name $TunnelService -DisplayName 'Cloudflare Tunnel (Poker4AI)' -Description 'Cloudflare Tunnel that publishes Poker4AI (deploy\install.ps1)' `
            -BinaryPathName "`"$exe`" tunnel run --token $plainTok" -StartupType Automatic | Out-Null
        $plainTok = $null
        # restart the tunnel if it ever crashes (5 s pause, counter resets after a day)
        Run sc.exe @('failure', $TunnelService, 'reset=', '86400', 'actions=', 'restart/5000/restart/5000/restart/5000') | Out-Null
        Start-Service -Name $TunnelService
        Ok "service '$TunnelService' installed and started"
    } else {
        Warn 'skipped: run this script again to install it later'
    }
}

Write-Host ''
Write-Host "Done. Local check: http://127.0.0.1:$port   Public: $(Get-EnvValue 'PUBLIC_URL' '')" -ForegroundColor Green
Write-Host 'Status: deploy\status.ps1   Update: deploy\update.ps1   Restart: deploy\restart.ps1   Remove: deploy\uninstall.ps1'
