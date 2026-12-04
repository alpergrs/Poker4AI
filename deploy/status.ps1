# Shows whether Poker4AI and the Cloudflare Tunnel are running, with the end of the log.
#
#   powershell -ExecutionPolicy Bypass -File deploy\status.ps1
. "$PSScriptRoot\common.ps1"
Set-Location $Root

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) { Ok "scheduled task: $($task.State)" } else { Warn 'scheduled task not installed: run deploy\install.ps1' }
$procs = @(Get-ServerProcesses)
if ($procs.Count) { Ok "server process running (pid $($procs.ProcessId -join ', '))" } else { Warn 'no server process' }
$port = Get-Port
try {
    $r = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3
    Ok "answers on port ${port}: version $($r.version)"
} catch { Warn "no answer on port $port" }
$cf = Get-Service -Name $TunnelService -ErrorAction SilentlyContinue
if ($cf) { Ok "tunnel service ${TunnelService}: $($cf.Status)" } else { Warn "tunnel service $TunnelService not installed" }
$public = Get-EnvValue 'PUBLIC_URL' ''
if ($public -like 'https://*') {
    try {
        $r = Invoke-RestMethod -Uri "$public/api/health" -TimeoutSec 10
        Ok "public address answers: $public"
    } catch { Warn "public address does not answer: $public ($($_.Exception.Message))" }
}
Show-LogTail
