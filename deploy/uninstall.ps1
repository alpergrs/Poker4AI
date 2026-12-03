# Stops Poker4AI and removes its scheduled task. Keeps .env, data\ (accounts, bots, hands) and logs\.
# The Cloudflare Tunnel service is left alone: remove it with  cloudflared service uninstall
#
#   powershell -ExecutionPolicy Bypass -File deploy\uninstall.ps1
. "$PSScriptRoot\common.ps1"
Assert-Admin

Say 'Stopping the server'
Stop-Server
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Ok "scheduled task '$TaskName' removed"
} else {
    Ok 'no scheduled task to remove'
}
Ok 'kept: .env, data\, logs\'
