/**
 * Auto-reconnecting WebSocket client for the Flint event stream.
 * Re-subscribes every run on reconnect and treats a silent socket as dead.
 */

import type { WsClientMessage, WsServerMessage } from "../types/contract";

export type WsStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface FlintSocketHandlers {
  onMessage(message: WsServerMessage): void;
  onStatus(status: WsStatus): void;
}

const HEARTBEAT_MS = 25_000;
const STALE_MS = 70_000;
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;

function defaultUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

function isServerMessage(value: unknown): value is WsServerMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

export class FlintSocket {
  private socket: WebSocket | null = null;
  private status: WsStatus = "closed";
  private attempt = 0;
  private reconnectTimer: number | undefined;
  private heartbeatTimer: number | undefined;
  private lastInboundAt = 0;
  private disposed = false;
  private readonly subscriptions = new Set<string>();
  private readonly handlers: FlintSocketHandlers;
  private readonly url: string;

  constructor(handlers: FlintSocketHandlers, url: string = defaultUrl()) {
    this.handlers = handlers;
    this.url = url;
  }

  connect(): void {
    if (this.disposed || this.socket) return;
    this.open();
  }

  subscribe(runId: string): void {
    this.subscriptions.add(runId);
    this.send({ type: "subscribe", runId });
  }

  unsubscribe(runId: string): void {
    this.subscriptions.delete(runId);
    this.send({ type: "unsubscribe", runId });
  }

  getStatus(): WsStatus {
    return this.status;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
    this.setStatus("closed");
  }

  private open(): void {
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.lastInboundAt = Date.now();
      this.setStatus("open");
      for (const runId of this.subscriptions) this.send({ type: "subscribe", runId });
      this.startHeartbeat();
    };

    socket.onmessage = (event: MessageEvent) => {
      this.lastInboundAt = Date.now();
      if (typeof event.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data) as unknown;
      } catch {
        return;
      }
      if (isServerMessage(parsed)) this.handlers.onMessage(parsed);
    };

    socket.onerror = () => {
      // `onclose` always follows; reconnect is scheduled there.
    };

    socket.onclose = () => {
      this.socket = null;
      this.stopHeartbeat();
      if (this.disposed) {
        this.setStatus("closed");
        return;
      }
      this.scheduleReconnect();
    };
  }

  private send(message: WsClientMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(message));
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== undefined) return;
    this.setStatus("reconnecting");
    const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** this.attempt);
    const delay = backoff + Math.floor(Math.random() * 250);
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (Date.now() - this.lastInboundAt > STALE_MS) {
        this.socket?.close();
        return;
      }
      this.send({ type: "ping" });
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer !== undefined) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private setStatus(status: WsStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.handlers.onStatus(status);
  }
}
