import { hostname, networkInterfaces } from 'node:os';
import { loadConfig } from './config';
import { createApp } from './app';
import { startUpkeep } from './upkeep';

// a promise nobody waited for must not take every table down; an unexpected throw still does (the
// state could be wrong), and the start script brings the server back within seconds
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

// every line of the log with its time
for (const k of ['log', 'warn', 'error'] as const) {
  const write = console[k].bind(console);
  console[k] = (...a: unknown[]) => write(new Date().toLocaleString('sv-SE'), ...a);
}

const cfg = loadConfig();
const app = createApp(cfg);
const stopUpkeep = startUpkeep(app.db, cfg.dataDir);
app.server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`port ${cfg.port} is already in use: set another PORT (and PUBLIC_URL) in .env`);
    process.exit(1);
  }
  throw e;
});
app.server.listen(cfg.port, cfg.host, () => {
  const urls = [`http://localhost:${cfg.port}`];
  if (cfg.host === '0.0.0.0' || cfg.host === '::') {
    urls.push(`http://${hostname()}:${cfg.port}`);
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) urls.push(`http://${a.address}:${cfg.port}`);
    }
  }
  console.log(`poker4ai is running. Open:\n  ${urls.join('\n  ')}\nBots connect to ws://<one of these hosts>:${cfg.port}/bot`);
});

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  console.log('shutting down');
  stopUpkeep();
  void app.close().then(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
