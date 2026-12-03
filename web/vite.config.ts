import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    fs: { allow: ['..'] },
    // during development the API and sockets come from the game server
    proxy: { '/api': 'http://localhost:8080', '/models': 'http://localhost:8080', '/watch': { target: 'ws://localhost:8080', ws: true } },
  },
  preview: { host: '0.0.0.0', port: 4173 },
});
