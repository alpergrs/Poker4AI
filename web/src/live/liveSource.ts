import type { DataSource, LeaderRow, TableSummary, WatchEvent } from '../../../shared/protocol';
import { api } from './api';

/** deadlines come in the server's clock; this computer's may be minutes off, so count from now */
export function localDeadlines(ev: { type?: string; deadline?: number; leftMs?: number } | WatchEvent) {
  const t = ev.type === 'table_state' ? (ev as Extract<WatchEvent, { type: 'table_state' }>).hand?.turn : (ev as { deadline?: number; leftMs?: number });
  if (t && t.leftMs !== undefined && t.deadline !== undefined) t.deadline = Date.now() + t.leftMs;
}

/**
 * Spectator feed from the real server, with automatic reconnect: WS /watch, or the same events as
 * Server-Sent Events from /watch/stream when the WebSocket cannot get through (an antivirus web
 * shield or a proxy on the way can block it while plain HTTPS works).
 */
export class LiveSource implements DataSource {
  private subs: ((e: WatchEvent) => void)[] = [];
  private ws?: WebSocket;
  private es?: EventSource;
  private retry = 0;
  /** WebSocket attempts in a row that never opened */
  private failedOpens = 0;
  /** a WebSocket opened once on this page: later drops are server restarts, not a blocked socket */
  private wsWorked = false;
  private mode: 'ws' | 'sse' = 'ws';
  private openTimer?: ReturnType<typeof setTimeout>;
  tableId: string;
  onStatus?: (connected: boolean) => void;

  constructor(tableId = 't1') {
    this.tableId = tableId;
  }

  /** 'ws' or 'sse', for the status line */
  get transport() { return this.mode; }

  subscribe(cb: (e: WatchEvent) => void) { this.subs.push(cb); }

  start() { this.connect(); }

  private paused = false;
  /** let go of the feed while nobody looks (a hidden tab), and pick it up again */
  pause(on: boolean) {
    if (on === this.paused) return;
    this.paused = on;
    if (on) this.drop(); else this.connect();
  }

  /** reconnect, e.g. after signing in or out, so the server sees the new session */
  restart() {
    this.drop();
    if (!this.paused) this.connect();
  }

  watch(tableId: string) {
    this.tableId = tableId;
    if (this.mode === 'sse') this.restart(); // a stream watches one table: open a new one
    else if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'watch', tableId }));
  }

  private emit(data: string) {
    const ev = JSON.parse(data) as WatchEvent;
    localDeadlines(ev);
    if (ev.type === 'table_state') this.tableId = ev.tableId;
    for (const s of this.subs) s(ev);
  }

  private drop() {
    clearTimeout(this.openTimer);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
    this.es?.close();
    this.es = undefined;
  }

  private connect() {
    if (this.mode === 'sse') return this.connectStream();
    const asked = this.tableId;
    const url = new URL(`watch?table=${encodeURIComponent(asked)}`, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    this.ws = ws;
    let opened = false;
    // a blocked WebSocket may neither open nor fail for a long time
    this.openTimer = setTimeout(() => { if (this.ws === ws && !opened) ws.close(); }, 6000);
    ws.onopen = () => {
      opened = true;
      clearTimeout(this.openTimer);
      this.retry = 0;
      this.failedOpens = 0;
      this.wsWorked = true;
      // another table was chosen while the line was opening
      if (this.tableId !== asked) ws.send(JSON.stringify({ type: 'watch', tableId: this.tableId }));
      this.onStatus?.(true);
    };
    ws.onmessage = (m) => this.emit(m.data);
    ws.onclose = () => {
      if (this.ws !== ws) return; // replaced on purpose
      clearTimeout(this.openTimer);
      this.ws = undefined;
      this.onStatus?.(false);
      if (!opened && !this.wsWorked && ++this.failedOpens >= 2) {
        this.mode = 'sse';
        return this.connectStream();
      }
      const wait = Math.min(10000, 500 * 2 ** this.retry++);
      setTimeout(() => { if (!this.ws && !this.es && !this.paused) this.connect(); }, wait);
    };
  }

  private connectStream() {
    const es = new EventSource(`watch/stream?table=${encodeURIComponent(this.tableId)}`);
    this.es = es;
    es.onopen = () => { this.retry = 0; this.onStatus?.(true); };
    es.onmessage = (m) => this.emit(m.data);
    es.onerror = () => {
      if (this.es !== es) return;
      this.onStatus?.(false);
      // EventSource retries by itself unless the server answered with an error
      if (es.readyState === EventSource.CLOSED) {
        this.es = undefined;
        const wait = Math.min(10000, 500 * 2 ** this.retry++);
        setTimeout(() => { if (!this.ws && !this.es && !this.paused) this.connect(); }, wait);
      }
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
