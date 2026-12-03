@echo off
rem Runs the Poker4AI server and restarts it if it stops. Started by the "Poker4AI" scheduled task.
cd /d "%~dp0.."
if not exist logs mkdir logs
:loop
for %%F in (logs\server.log) do if %%~zF GTR 10485760 move /y logs\server.log logs\server.old.log >nul
echo [%date% %time%] starting>> logs\server.log
node --env-file-if-exists=.env --disable-warning=ExperimentalWarning --import tsx src\server\index.ts >> logs\server.log 2>&1
echo [%date% %time%] server stopped (exit code %errorlevel%), restarting in 5 seconds>> logs\server.log
rem ping as a sleep: "timeout" does not work without a console
ping -n 6 127.0.0.1 >nul
goto loop
