import { loadConfig } from './config';
import { createApp } from './app';

const cfg = loadConfig();
const app = createApp(cfg);
app.server.listen(cfg.port, cfg.host, () => {
  console.log(`poker4ai listening on http://${cfg.host}:${cfg.port}  (bots: ws /bot, spectators: ws /watch)`);
});

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  console.log('shutting down');
  void app.close().then(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
