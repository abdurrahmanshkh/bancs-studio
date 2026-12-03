let csrf = '';
let sessionPromise: Promise<void> | null = null;

async function decode<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error ?? `Request failed (${response.status}).`);
  }
  return response.json() as Promise<T>;
}

export function connect() {
  sessionPromise ??= (async () => {
    const launch = new URLSearchParams(location.hash.slice(1)).get('launch');
    if (launch) history.replaceState(null, '', location.pathname + location.search);
    const response = launch
      ? await fetch('/api/session/bootstrap', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: launch }),
      })
      : await fetch('/api/session');
    const result = response.ok ? await decode<{ csrf: string }>(response) : await decode<{ csrf: string }>(await fetch('/api/session'));
    csrf = result.csrf;
  })();
  return sessionPromise;
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  await connect();
  return decode(await fetch(`/api${path}`, {
    signal, credentials: 'same-origin',
    ...(body !== undefined ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BaNCS-CSRF': csrf },
      body: JSON.stringify(body),
    } : {}),
  }));
}

export async function download(server: string, path: string, name: string) {
  await connect();
  const response = await fetch('/api/files/download', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-BaNCS-CSRF': csrf },
    body: JSON.stringify({ server, path }),
  });
  if (!response.ok) await decode(response);
  const href = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 5000);
}

export function watchEvents(callback: (event: { type: string; environmentChanged?: boolean }) => void, state: (connected: boolean) => void) {
  let stopped = false;
  let timer: number;
  let socket: WebSocket | undefined;
  let retry = 600;
  function reconnect() {
    if (stopped) return;
    socket = new WebSocket(`ws://${location.host}/events`);
    socket.onopen = () => { retry = 600; state(true); callback({ type: 'RESYNC' }); };
    socket.onclose = () => {
      if (stopped) return;
      state(false);
      timer = window.setTimeout(reconnect, retry);
      retry = Math.min(retry * 2, 15000);
    };
    socket.onmessage = message => {
      try { const event = JSON.parse(message.data); if (typeof event.type === 'string') callback(event); } catch { /* Invalid messages carry no state. */ }
    };
  }
  reconnect();
  return () => { stopped = true; clearTimeout(timer); socket?.close(); };
}
