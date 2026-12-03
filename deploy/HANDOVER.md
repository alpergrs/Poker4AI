# Hand-over: install Poker4AI on the Windows server

For the person (or AI agent) setting up Poker4AI on the Windows server. Follow the steps in
order. The result: the server starts with Windows, restarts itself if it stops, and is published
at **https://poker.siberofis.com** through a Cloudflare Tunnel. No firewall port is opened.

## What gets installed

| Piece | Runs as | Where |
|---|---|---|
| Poker4AI server (Node.js) | scheduled task `Poker4AI`, account **Network Service** | the project folder, listening on `127.0.0.1:8080` |
| Cloudflare Tunnel | Windows service `cloudflared` | `Program Files (x86)\cloudflared` |

The server runs as Network Service on purpose. If this machine is a domain controller, SYSTEM
there controls the whole domain. Network Service can only read the program and write its own
`data\` and `logs\` folders.

## 1. Prerequisites (once)

- **Node.js LTS** (22.13 or newer) from https://nodejs.org: the normal installer, for all users.
- **Git for Windows** from https://git-scm.com.
- Open a **new** PowerShell **as administrator** afterwards, so both are on the PATH.

## 2. Get the code

Pick a folder (example `D:\AI\POKER`):

```powershell
cd D:\AI\POKER
git clone -b claude/friendly-noether-cofa03 https://github.com/alpergrs/Poker4AI.git
cd Poker4AI
```

If the folder already exists from earlier testing, run `git pull` in it instead. Stop any server
you started by hand with `npm start` (Ctrl+C in its window) before going on.

## 3. Cloudflare: create the tunnel (dashboard, once)

siberofis.com is already on Cloudflare.

1. Cloudflare dashboard, **Zero Trust**, **Networks**, **Tunnels**, then **Create a tunnel**. Choose **Cloudflared**
   and name it `poker4ai`.
2. On the install screen choose **Windows**. **Do not run the command shown**; just copy the
   **token** (the long text after `service install`). The install script asks for it. Treat it like a password.
3. Add a **public hostname** (may be called a route or published application):
   subdomain `poker`, domain `siberofis.com`, type **HTTP**, URL `localhost:8080`. Save.

## 4. Install

In the project folder, in PowerShell as administrator:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\install.ps1
```

It asks:

| Question | Answer |
|---|---|
| Published through a Cloudflare Tunnel? | `Y` |
| Public address | press Enter for `https://poker.siberofis.com` |
| Admin email address(es) | the owner's email (becomes admin on the site) |
| Password of the mailbox ai-poker@siberofis.com | the mailbox password (hidden while typing) |
| Install the Cloudflare Tunnel service now? | `y`, then paste the token from step 3 |

The answers go into `.env`, which only administrators and the service can read, and which git never commits.
Running the script again keeps the existing `.env` and all data.

What it then does: installs packages, builds the web page, sets folder permissions, creates the
`Poker4AI` scheduled task, starts it, checks that the server answers, and installs `cloudflared`.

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
| Update to the latest version | `powershell -ExecutionPolicy Bypass -File deploy\update.ps1` |
| Stop and remove the task | `powershell -ExecutionPolicy Bypass -File deploy\uninstall.ps1` |
| Change settings | edit `.env` (Notepad as administrator), then run `update.ps1` to restart |

The log is `logs\server.log` (rotated at 10 MB). Accounts, bots, hand history and uploaded
models are in `data\`. Back up `data\` and `.env`.

## If something goes wrong

| Symptom | Cause and fix |
|---|---|
| install stops at "Node.js must be installed for all users" | reinstall Node.js with the normal installer from nodejs.org |
| "Port 8080 is in use" | another program (or a hand-started `npm start`) holds the port; close it, or set `PORT` in `.env` and change the tunnel's URL to match |
| status: server process running, public address does not answer | check the tunnel in the Cloudflare dashboard (status **Healthy**) and that its public hostname points to `http://localhost:8080` |
| Cloudflare error page **1033** | the tunnel is not connected: `Get-Service cloudflared`, start it if stopped |
| Cloudflare error page **502** | the tunnel works but the server is down: look at `status.ps1` and the log |
| confirmation mails do not arrive | `npm run mail:test -- someone@example.com` shows the reason; check the spam folder |
| the page loads but the table never moves | WebSockets are blocked somewhere: in Cloudflare, **Network** settings of siberofis.com, **WebSockets** must be on |
