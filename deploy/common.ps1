# Shared helpers for the Poker4AI deploy scripts. Dot-sourced, not run on its own.
$ErrorActionPreference = 'Stop'

$Root     = Split-Path -Parent $PSScriptRoot
$TaskName = 'Poker4AI'
$EnvFile  = Join-Path $Root '.env'

# Well-known SIDs, so the scripts work on Windows in any language
$SidNetworkService = 'S-1-5-20'
$SidSystem         = 'S-1-5-18'
$SidAdmins         = 'S-1-5-32-544'

function Say($text)  { Write-Host "==> $text" -ForegroundColor Cyan }
function Ok($text)   { Write-Host "    OK  $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    !!  $text" -ForegroundColor Yellow }
function Fail($text) { Write-Host "    XX  $text" -ForegroundColor Red; exit 1 }

function Assert-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Fail 'Run this in PowerShell opened with "Run as administrator".'
    }
}

function Get-AccountName($sid) {
    ([Security.Principal.SecurityIdentifier]$sid).Translate([Security.Principal.NTAccount]).Value
}

# Runs a native command and stops the script if it fails
function Run($exe, [string[]]$arguments) {
    & $exe @arguments
    if ($LASTEXITCODE -ne 0) { Fail "$exe $($arguments -join ' ') failed (exit code $LASTEXITCODE)" }
}

function Get-EnvValue($name, $default) {
    if (Test-Path $EnvFile) {
        foreach ($line in Get-Content $EnvFile) {
            if ($line -match "^\s*$name\s*=\s*(.*)$") {
                $v = $Matches[1].Trim()
                # quotes around a value are not part of it
                if ($v.Length -ge 2 -and $v[0] -eq $v[-1] -and "'`"``".Contains([string]$v[0])) { $v = $v.Substring(1, $v.Length - 2) }
                return $v
            }
        }
    }
    return $default
}

function Get-Port { [int](Get-EnvValue 'PORT' '8080') }

# The tunnel gets its own Windows service, so it can live next to other cloudflared services on
# the same machine ("cloudflared service install" always uses the name Cloudflared). If the public
# hostname was added to a tunnel that already runs here, TUNNEL_SERVICE in .env names that service.
$TunnelService = Get-EnvValue 'TUNNEL_SERVICE' 'CloudflaredPoker4AI'

function Test-PortInUse([int]$port) {
    [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

# cloudflared.exe, if installed (the MSI puts it in Program Files (x86))
function Get-CloudflaredExe {
    $candidates = @("${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe", "$env:ProgramFiles\cloudflared\cloudflared.exe")
    $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

# The server's node.exe processes started from this folder
function Get-ServerProcesses {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine -like '*src\server\index.ts*' -and $_.CommandLine -like '*--env-file-if-exists=.env*' }
}

function Stop-Server {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
    # the restart loop (cmd.exe) and node: make sure both are gone
    Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" |
        Where-Object { $_.CommandLine -like '*deploy\run-server.cmd*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Get-ServerProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
}

function Start-Server { Start-ScheduledTask -TaskName $TaskName }

# npm ci wipes node_modules and downloads everything again. It is needed only when the list of
# packages changed; the list that was installed last is remembered inside node_modules.
function Test-PackagesCurrent($dir) {
    $mark = Join-Path $dir 'node_modules\.installed-lock'
    (Test-Path $mark) -and ((Get-Content $mark -Raw).Trim() -eq (Get-FileHash (Join-Path $dir 'package-lock.json')).Hash)
}
function Install-Packages($dir) {
    Run npm @('--prefix', $dir, 'ci', '--no-audit', '--no-fund')
    (Get-FileHash (Join-Path $dir 'package-lock.json')).Hash | Set-Content (Join-Path $dir 'node_modules\.installed-lock') -Encoding ASCII
}

# Puts $new in the place of $old, keeping the old folder until the new one is there
function Switch-Folder($new, $old) {
    $aside = "$old-old"
    # an earlier run was cut off in the middle: the folder put aside is the good one
    if (-not (Test-Path $old) -and (Test-Path $aside)) { Rename-Item $aside (Split-Path -Leaf $old) }
    if (Test-Path $aside) { Remove-Item $aside -Recurse -Force }
    if (Test-Path $old) { Rename-Item $old (Split-Path -Leaf $aside) }
    # a virus scanner may still be reading a file that was just written: try for a while
    for ($i = 1; ; $i++) {
        try { Move-Item $new $old -ErrorAction Stop; break } catch {
            if ($i -lt 10) { Start-Sleep -Seconds 1; continue }
            if ((Test-Path $aside) -and -not (Test-Path $old)) { Rename-Item $aside (Split-Path -Leaf $old) }
            throw
        }
    }
    if (Test-Path $aside) { Remove-Item $aside -Recurse -Force -ErrorAction SilentlyContinue }
}

function Test-Health {
    $port = Get-Port
    for ($i = 0; $i -lt 20; $i++) {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3
            if ($r.ok) { return $true }
        } catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Show-LogTail {
    $log = Join-Path $Root 'logs\server.log'
    if (Test-Path $log) {
        Write-Host '---- last lines of logs\server.log ----'
        Get-Content $log -Tail 25
        Write-Host '---------------------------------------'
    }
}
