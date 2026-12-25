import type { Server as HttpServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { WsClientMessage, WsServerMessage } from "../api/contract.js";
import type { RunManager } from "./run-manager.js";
import { webJson } from "./web-json.js";
import { isLoopbackHost, isLoopbackOrigin } from "./routes.js";

export function attachWebSocketServer(httpServer: HttpServer, runManager: RunManager): WebSocketServer {
  // P0-1 FIX: Enforce loopback Host & Origin on WebSocket upgrades!
  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    verifyClient: (info, done) => {
      const host = info.req.headers.host;
      const origin = info.origin || info.req.headers.origin;
      if (host && !isLoopbackHost(host)) {
        done(false, 403, "Forbidden Host");
        return;
      }
      if (origin && !isLoopbackOrigin(origin)) {
        done(false, 403, "Forbidden Origin");
        return;
      }
      done(true);
    },
  });
  const subscriptions = new Map<WebSocket, Set<string>>();

  const send = (socket: WebSocket, message: WsServerMessage): void => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(webJson(message, message.type === "snapshot" ? message.detail.summary : undefined));
    }
  };

  const subscribe = async (socket: WebSocket, runId: string): Promise<void> => {
    subscriptions.get(socket)?.add(runId);
    try {
      const detail = await runManager.getRunDetail(runId);
      if (detail && subscriptions.get(socket)?.has(runId)) {
        send(socket, { type: "snapshot", runId, detail });
      } else if (!detail) {
        send(socket, { type: "error", message: `Run not found: ${runId}` });
      }
    } catch {
      send(socket, { type: "error", message: "Failed to load run snapshot" });
    }
  };

  const unsubscribeEvents = runManager.subscribeEvents((runId, event) => {
    for (const [socket, runIds] of subscriptions) {
      if (runIds.has(runId)) send(socket, { type: "event", runId, event });
    }
  });
  const unsubscribeRuns = runManager.subscribeRunsUpdated((runs) => {
    for (const socket of wss.clients) send(socket, { type: "runs_updated", runs });
  });

  wss.on("connection", (socket, request) => {
    subscriptions.set(socket, new Set());
    send(socket, { type: "hello", version: "0.1.0" });

    const url = new URL(request.url ?? "/ws", "http://localhost");
    const initialRunId = url.searchParams.get("runId");
    if (initialRunId) void subscribe(socket, initialRunId);

    socket.on("message", (raw) => {
      void (async () => {
        let message: WsClientMessage;
        try {
          message = JSON.parse(raw.toString()) as WsClientMessage;
        } catch {
          send(socket, { type: "error", message: "Invalid JSON message" });
          return;
        }
        if (message.type === "ping") {
          send(socket, { type: "pong" });
          return;
        }
        if (message.type === "subscribe" && typeof message.runId === "string" && message.runId) {
          await subscribe(socket, message.runId);
          return;
        }
        if (message.type === "unsubscribe" && typeof message.runId === "string" && message.runId) {
          subscriptions.get(socket)?.delete(message.runId);
          return;
        }
        send(socket, { type: "error", message: "Unsupported message" });
      })().catch(() => send(socket, { type: "error", message: "Failed to process message" }));
    });

    const cleanup = (): void => {
      subscriptions.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  wss.on("close", () => {
    subscriptions.clear();
    unsubscribeEvents();
    unsubscribeRuns();
  });
  return wss;
}
