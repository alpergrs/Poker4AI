# Hand-over: install Poker4AI on the Windows server

For the person (or AI agent) setting up Poker4AI on the Windows server. Follow the steps in
order. The result: the server starts with Windows, restarts itself if it stops, and is published
at **https://poker.siberofis.com** through a Cloudflare Tunnel. No firewall port is opened.

## What gets installed

| Piece | Runs as | Where |
|---|---|---|
| Poker4AI server (Node.js) | scheduled task `Poker4AI`, account **Network Service** | the project folder, listening on `127.0.0.1:<port>` (8080 unless another program has it) |
| Cloudflare Tunnel | Windows service `CloudflaredPoker4AI` | `Program Files (x86)\cloudflared` (shared with other tunnels on the machine, if any) |

The server runs as Network Service on purpose. If this machine is a domain controller, SYSTEM
there controls the whole domain. Network Service can only read the program and write its own
`data\` and `logs\` folders.

## 1. Prerequisites (once)

- **Node.js LTS** (22.13 or newer) from https://nodejs.org: the normal installer, for all users.
- **Git for Windows** from https://git-scm.com.
- Open a **new** PowerShell **as administrator** afterwards, so both are on the PATH.

## 2. Get the code

Pick a folder (example `D:\www`):

```powershell
cd D:\www
git clone -b claude/friendly-noether-cofa03 https://github.com/alpergrs/Poker4AI.git PokerAI
cd PokerAI
```

If the folder already exists from earlier testing, run `git pull` in it instead. Stop any server
you started by hand with `npm start` (Ctrl+C in its window) before going on.

Check which local port is free for the server. 8080 is the default, but another program may
already have it (on HELL it belongs to the UniFi controller; Poker4AI uses **8002** there):

```powershell
Get-NetTCPConnection -LocalPort 8080,8002 -State Listen -ErrorAction SilentlyContinue
```

No output means the port is free. The install script asks for the port and refuses one in use.

## 3. Cloudflare: create the tunnel (dashboard, once)

siberofis.com is already on Cloudflare.

1. Cloudflare dashboard, **Zero Trust**, **Networks**, **Tunnels**, then **Create a tunnel**. Choose **Cloudflared**
   and name it `poker4ai`.
2. On the install screen choose **Windows**. **Do not run the command shown**; just copy the
   **token** (the long text after `service install`). The install script asks for it. Treat it like a password.
   The shown command would create a service named `Cloudflared`, which clashes with other
   tunnels on the same machine; the script creates its own service `CloudflaredPoker4AI` instead.
3. Add a **public hostname** (may be called a route or published application):
   subdomain `poker`, domain `siberofis.com`, type **HTTP**, URL `localhost:<port>` with the
   port from step 2 (`localhost:8002` on HELL). Save.

**Alternative without a new tunnel.** If this machine already runs a tunnel that is managed from
the dashboard (created with a token, not with a local `config.yml`), you can add the public
hostname `poker` / `siberofis.com` / HTTP / `localhost:<port>` to that tunnel instead. Then no
token and no new service are needed: answer `N` to the tunnel question of the install script and
put the name of that tunnel's Windows service into `.env`, for example `TUNNEL_SERVICE=Cloudflared`,
so that `status.ps1` watches the right service. The trade-off: stopping that service also takes
Poker4AI offline.

## 4. Install

In the project folder, in PowerShell as administrator:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\install.ps1
```

It asks:

| Question | Answer |
|---|---|
| Local port for the server | press Enter for 8080, or the free port from step 2 (`8002` on HELL) |
| Published through a Cloudflare Tunnel? | `Y` |
| Public address | press Enter for `https://poker.siberofis.com` |
| Admin email address(es) | the owner's email (becomes admin on the site) |
| Password of the mailbox ai-poker@siberofis.com | the mailbox password (hidden while typing) |
| Install the Cloudflare Tunnel service now? | `y`, then paste the token from step 3 |

The answers go into `.env`, which only administrators and the service can read, and which git never commits.
Running the script again keeps the existing `.env` and all data.

What it then does: installs packages, builds the web page, sets folder permissions, creates the
`Poker4AI` scheduled task, starts it, checks that the server answers, and creates the
`CloudflaredPoker4AI` service (downloading `cloudflared` first if it is not on the machine yet).

## 5. Check

```powershell
powershell -ExecutionPolicy Bypass -File deploy\status.ps1
```

All lines should be green, including "public address answers". Then open
https://poker.siberofis.com, sign up with the admin email, and click the link in the
confirmation email. The **ADMIN** badge appears on **My bots**.

Before relying on it, restart the machine once and run `status.ps1` again: the server and
the tunnel should both come back on their own.

## Everyday use

| Task | Command (PowerShell as administrator, in the project folder) |
|---|---|
| See status and the log | `powershell -ExecutionPolicy Bypass -File deploy\status.ps1` |
| Update to the latest version | `powershell -ExecutionPolicy Bypass -File deploy\update.ps1` (builds while the site keeps running; it is away for some seconds at the end) |
| Stop and remove the task | `powershell -ExecutionPolicy Bypass -File deploy\uninstall.ps1` (add `-Tunnel` to remove the tunnel service too) |
| Restart, e.g. after a change in `.env` (edit it with Notepad as administrator) | `powershell -ExecutionPolicy Bypass -File deploy\restart.ps1` |

A restart calls off the hands being played (nobody loses chips); people whose page is open sit down
again by themselves.

The log is `logs\server.log` (moved to `server.old.log` at a restart when it is over 10 MB). Accounts,
bots, hand history and uploaded models are in `data\`.

**Backup.** The server copies its database once a day to `data\backups\poker4ai-<date>.db` and keeps the
last 7. Copy `data\backups`, `data\models` and `.env` to another machine now and then (not
`data\poker4ai.db` itself: while the server runs, its newest changes are in a second file beside it). To
go back to a copy: stop the server (`Stop-ScheduledTask Poker4AI`, and end its node.exe), delete
`data\poker4ai.db`, `poker4ai.db-wal` and `poker4ai.db-shm`, put the copy there as `poker4ai.db`, and run
`restart.ps1`.

## If something goes wrong

| Symptom | Cause and fix |
|---|---|
| install stops at "Node.js must be installed for all users" | reinstall Node.js with the normal installer from nodejs.org |
| log: `EPERM: operation not permitted, lstat 'D:\...'` | Network Service may not read a parent folder of the project; `install.ps1` grants it read-attributes on each parent, run it again (or `icacls <folder> /grant *S-1-5-20:(RA)`) |
| "Port ... is in use" | another program (or a hand-started `npm start`) holds the port; close it, or set `PORT` in `.env` and change the tunnel's URL to match |
| status: server process running, public address does not answer | check the tunnel in the Cloudflare dashboard (status **Healthy**) and that its public hostname points to `http://localhost:<port>` (the `PORT` in `.env`) |
| Cloudflare error page **1033** | the tunnel is not connected: `Get-Service CloudflaredPoker4AI`, start it if stopped |
| Cloudflare error page **502** | the tunnel works but the server is down: look at `status.ps1` and the log |
| confirmation mails do not arrive | `npm run mail:test -- someone@example.com` shows the reason; check the spam folder |
| the page loads but the table never moves | WebSockets are blocked somewhere: in Cloudflare, **Network** settings of siberofis.com, **WebSockets** must be on |
