// Thin fetch + websocket client for the editor server.

import type { ServerEvent } from "../../shared/types";

export async function api<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const res = await fetch(path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok && res.status !== 409) throw new Error(data.error ?? res.statusText);
  return data;
}

type Listener = (ev: ServerEvent) => void;
const listeners = new Set<Listener>();
let socket: WebSocket | null = null;
let connected = false;
const statusListeners = new Set<(up: boolean) => void>();

function connect(): void {
  socket = new WebSocket(`ws://${location.host}/ws`);
  socket.onopen = () => {
    connected = true;
    for (const l of statusListeners) l(true);
  };
  socket.onmessage = (m) => {
    const ev = JSON.parse(m.data) as ServerEvent;
    for (const l of listeners) l(ev);
  };
  socket.onclose = () => {
    connected = false;
    for (const l of statusListeners) l(false);
    setTimeout(connect, 1000);
  };
}

export function onServerEvent(fn: Listener): () => void {
  if (!socket) connect();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function onConnection(fn: (up: boolean) => void): () => void {
  if (!socket) connect();
  statusListeners.add(fn);
  fn(connected);
  return () => statusListeners.delete(fn);
}
