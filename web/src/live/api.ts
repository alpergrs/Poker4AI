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

/** is a Poker4AI server behind this page? (false for the static mockup) */
export async function serverAvailable(): Promise<boolean> {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2500);
    const res = await fetch('api/health', { signal: ctl.signal, credentials: 'same-origin' });
    clearTimeout(t);
    if (!res.ok) return false;
    return (await res.json()).ok === true;
  } catch {
    return false;
  }
}
