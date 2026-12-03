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

    $tunnel = (Read-Host 'Will it be published through a Cloudflare Tunnel at https://poker.siberofis.com? (Y/n)')
    if ($tunnel -notmatch '^[nN]') {
        $publicUrl = Read-Host 'Public address [https://poker.siberofis.com]'
        if (-not $publicUrl) { $publicUrl = 'https://poker.siberofis.com' }
        $lines = $lines -replace '^PUBLIC_URL=.*$', "PUBLIC_URL=$publicUrl"
        $lines += 'HOST=127.0.0.1'
        $lines += 'TRUST_PROXY=1'
    }
    $admins = Read-Host 'Admin email address(es), comma separated'
    $lines = $lines -replace '^ADMIN_EMAILS=.*$', "ADMIN_EMAILS=$admins"
    $secure = Read-Host 'Password of the mailbox ai-poker@siberofis.com (input hidden)' -AsSecureString
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    $lines = $lines | ForEach-Object { if ($_ -match '^SMTP_PASS=') { "SMTP_PASS=$plain" } else { $_ } }
    Set-Content -Path $EnvFile -Value $lines -Encoding ASCII
    $plain = $null
    Ok '.env written'
}
# only administrators, SYSTEM and the service account may read .env (it holds the mail password)
Run icacls @($EnvFile, '/inheritance:r', '/grant:r', "*${SidAdmins}:F", "*${SidSystem}:F", "*${SidNetworkService}:R") | Out-Null
Ok '.env readable only by administrators and the service'

# ---------------------------------------------------------------- 3. packages and build
Say 'Installing packages and building the web page (takes a minute)'
Run npm @('ci', '--no-audit', '--no-fund')
Run npm @('--prefix', 'web', 'ci', '--no-audit', '--no-fund')
Run npm @('run', 'build:web')
Ok 'built'

# ---------------------------------------------------------------- 4. folders and permissions
Say 'Folders and permissions'
foreach ($d in 'data', 'logs') { New-Item -ItemType Directory -Force -Path (Join-Path $Root $d) | Out-Null }
# the service account reads the program and writes only to data\ and logs\
Run icacls @($Root, '/grant', "*${SidNetworkService}:(OI)(CI)RX") | Out-Null
foreach ($d in 'data', 'logs') { Run icacls @((Join-Path $Root $d), '/grant', "*${SidNetworkService}:(OI)(CI)M") | Out-Null }
Ok 'Network Service can read the program and write data\ and logs\'

# ---------------------------------------------------------------- 5. the service (scheduled task)
Say "Scheduled task '$TaskName' (starts with Windows, runs as Network Service)"
Stop-Server
$port = Get-Port
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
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
Say 'Cloudflare Tunnel'
if (Get-Service -Name cloudflared -ErrorAction SilentlyContinue) {
    Ok 'cloudflared service already installed'
} else {
    $answer = Read-Host 'Install the Cloudflare Tunnel service now? You need the tunnel token from the Cloudflare dashboard. (y/N)'
    if ($answer -match '^[yY]') {
        $msi = Join-Path $env:TEMP 'cloudflared-windows-amd64.msi'
        Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.msi' -OutFile $msi
        $p = Start-Process msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qn') -Wait -PassThru
        if ($p.ExitCode -ne 0) { Fail "cloudflared installer failed (exit code $($p.ExitCode))" }
        $exe = @("${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe", "$env:ProgramFiles\cloudflared\cloudflared.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $exe) { Fail 'cloudflared.exe not found after installing' }
        $tok = Read-Host 'Tunnel token (input hidden)' -AsSecureString
        $plainTok = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($tok))
        & $exe service install $plainTok
        $plainTok = $null
        if ($LASTEXITCODE -ne 0) { Fail 'cloudflared service install failed' }
        Ok 'cloudflared installed and running as a service'
    } else {
        Warn 'skipped: install it later with this script, or with the command the Cloudflare dashboard shows'
    }
}

Write-Host ''
Write-Host "Done. Local check: http://127.0.0.1:$port   Public: $(Get-EnvValue 'PUBLIC_URL' '')" -ForegroundColor Green
Write-Host 'Status: deploy\status.ps1   Update: deploy\update.ps1   Remove: deploy\uninstall.ps1'
