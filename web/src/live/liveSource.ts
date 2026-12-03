import type { DataSource, LeaderRow, TableSummary, WatchEvent } from '../../../shared/protocol';
import { api } from './api';

/** Spectator feed from the real server: WS /watch, with automatic reconnect. */
export class LiveSource implements DataSource {
  private subs: ((e: WatchEvent) => void)[] = [];
  private ws?: WebSocket;
  private retry = 0;
  tableId: string;
  onStatus?: (connected: boolean) => void;

  constructor(tableId = 't1') {
    this.tableId = tableId;
  }

  subscribe(cb: (e: WatchEvent) => void) { this.subs.push(cb); }

  start() { this.connect(); }

  /** reconnect, e.g. after signing in or out, so the server sees the new session */
  restart() {
    const old = this.ws;
    this.ws = undefined;
    old?.close();
    this.connect();
  }

  watch(tableId: string) {
    this.tableId = tableId;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'watch', tableId }));
  }

  private connect() {
    const url = new URL(`watch?table=${encodeURIComponent(this.tableId)}`, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => { this.retry = 0; this.onStatus?.(true); };
    ws.onmessage = (m) => {
      const ev = JSON.parse(m.data) as WatchEvent;
      if (ev.type === 'table_state') this.tableId = ev.tableId;
      for (const s of this.subs) s(ev);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // replaced on purpose
      this.onStatus?.(false);
      const wait = Math.min(10000, 500 * 2 ** this.retry++);
      setTimeout(() => { if (this.ws === ws) this.connect(); }, wait);
    };
  }

  async leaderboard(): Promise<LeaderRow[]> {
    try {
      return (await api<{ leaderboard: LeaderRow[] }>('api/leaderboard')).leaderboard;
    } catch {
      return [];
    }
  }

  async tables(): Promise<TableSummary[]> {
    return (await api<{ tables: TableSummary[] }>('api/tables')).tables;
  }
}
