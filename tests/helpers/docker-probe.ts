import { execFileSync } from "node:child_process";

function probeBinary(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { timeout: 5000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Synchronous host probe so `it.skipIf(!HAS_DOCKER)` reports honest `skipped` instead of false-green pass. */
export const HAS_DOCKER = probeBinary("docker", ["info", "--format", "{{.ServerVersion}}"]);

/** Synchronous host probe for working `bwrap` user-namespace sandbox. */
export const HAS_BWRAP = probeBinary("bwrap", [
  "--ro-bind",
  "/",
  "/",
  "--unshare-net",
  "--clearenv",
  "/bin/true",
]);

export function pickLocalBaseImageSync(): string {
  for (const candidate of ["node:22-slim", "python:3.12-slim", "python:3.11-slim", "alpine:3.20"]) {
    if (probeBinary("docker", ["image", "inspect", candidate])) {
      return candidate;
    }
  }
  return "alpine:3.20";
}
