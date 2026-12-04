# Stops Poker4AI and removes its scheduled task. Keeps .env, data\ (accounts, bots, hands) and logs\.
# The Cloudflare Tunnel service is left alone unless you add -Tunnel:
#
#   powershell -ExecutionPolicy Bypass -File deploy\uninstall.ps1 [-Tunnel]
param([switch]$Tunnel)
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
if ($Tunnel) {
    if (Get-Service -Name $TunnelService -ErrorAction SilentlyContinue) {
        Stop-Service -Name $TunnelService -Force -ErrorAction SilentlyContinue
        Run sc.exe @('delete', $TunnelService) | Out-Null
        Ok "tunnel service '$TunnelService' removed (delete the tunnel in the Cloudflare dashboard too)"
    } else {
        Ok 'no tunnel service to remove'
    }
} else {
    Ok "kept: tunnel service '$TunnelService' (remove it with -Tunnel)"
}
Ok 'kept: .env, data\, logs\'
