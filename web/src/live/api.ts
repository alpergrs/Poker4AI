// Small client for the Poker4AI HTTP API (same origin, session cookie).
export interface Me { userId: string; name: string; email: string; admin: boolean }
export interface MyBot {
  botId: string; name: string; characterId: string; variant: number; modelUrl: string | null; rebuys: number; created: number; tableId: string | null;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown; raw?: Blob | ArrayBuffer; headers?: Record<string, string> } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    credentials: 'same-origin',
    headers: { ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    body: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? `request failed (${res.status})`);
  return data as T;
}

/**
 * Is a Poker4AI server behind this page? 'none': it was opened from somewhere without one (a static
 * copy of the site), so the built-in demo plays. 'wait': no answer yet (a slow line, or the server
 * is just restarting): ask again.
 */
export async function findServer(): Promise<'live' | 'none' | 'wait'> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch('api/health', { signal: ctl.signal, credentials: 'same-origin' });
    if (res.status >= 500 || res.status === 429) return 'wait';
    if (!res.ok) return 'none';
    return (await res.json().catch(() => ({}))).ok === true ? 'live' : 'none';
  } catch {
    return location.protocol === 'file:' ? 'none' : 'wait';
  } finally {
    clearTimeout(t);
  }
}
