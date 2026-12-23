import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SkillInfo } from "../types.js";
import type { IFlintRunner } from "../core-interfaces.js";
import { RunManager } from "./run-manager.js";
import { createApiHandler } from "./routes.js";
import { attachWebSocketServer } from "./ws.js";

export interface FlintServerOptions {
  host?: string;
  port?: number;
  runner: IFlintRunner;
  staticDir?: string;
  skillsDetector?: (dirs: string[]) => Promise<SkillInfo[]>;
}

export async function startFlintServer(opts: FlintServerOptions) {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 3737;
  const runManager = new RunManager(opts.runner);
  const handler = createApiHandler({
    runManager,
    runner: opts.runner,
    staticDir: opts.staticDir,
    skillsDetector: opts.skillsDetector,
  });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  const wss = attachWebSocketServer(server, runManager);

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address() as AddressInfo;
  const port = address.port;
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      for (const client of wss.clients) client.terminate();
      const webSocketClosed = new Promise<void>((resolve) => wss.close(() => resolve()));
      const httpClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await Promise.all([webSocketClosed, httpClosed]);
      await runManager.shutdown({ abortRuns: true });
    })();
    return closePromise;
  };

  return { server, port, url, runManager, close };
}

export { RunManager } from "./run-manager.js";
export { createApiHandler } from "./routes.js";
export { attachWebSocketServer } from "./ws.js";
