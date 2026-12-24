import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createDefaultSavedConfig } from "../src/config.js";
import { startFlintServer } from "../src/server/index.js";
import type {
  FlintSavedConfig,
  RunDetail,
  RunSummary,
  StartRunRequest,
  WsServerMessage,
} from "../src/api/contract.js";
import type {
  IAuditEventBus,
  IAuditOrchestrator,
  IBlackboardStore,
  IFlintRunner,
} from "../src/core-interfaces.js";
import type {
  DeliveryBehavior,
  DoctorReport,
  FlintEvent,
  FlintEventPayload,
  TelemetrySnapshot,
  VerificationRecord,
} from "../src/types.js";

function telemetry(overrides: Partial<TelemetrySnapshot> = {}): TelemetrySnapshot {
  return {
    totalCostUsd: 0.25,
    budgetUsd: 5,
    elapsedSec: 1,
    wallClockSec: 1800,
    cacheHitRate: 0,
    activeAgents: 1,
    queuedAgents: 0,
    touchedFilesCount: 2,
    totalSourceFilesCount: 4,
    untouchedDirs: ["src/"],
    factsCount: 0,
    claims: { total: 0, passed: 0, rejected: 0, needEvidence: 0, pending: 0 },
    verified: { confirmed: 0, refuted: 0, envBlocked: 0 },
    sameFamilyWarning: false,
    formatted: "cost=$0.25/$5.00",
    ...overrides,
  };
}

class MockEventBus implements IAuditEventBus {
  readonly eventsFilePath: string;
  private readonly events: FlintEvent[] = [];
  private readonly listeners = new Set<(event: FlintEvent) => void>();

  constructor(readonly runId: string, auditDir: string) {
    this.eventsFilePath = path.join(auditDir, "events.jsonl");
  }

  emit<T extends FlintEventPayload>(payload: T): FlintEvent {
    const event = {
      ...payload,
      seq: this.events.length + 1,
      ts: new Date().toISOString(),
      runId: this.runId,
    } as FlintEvent;
    this.events.push(event);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  subscribe(listener: (event: FlintEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  readAll(offset = 0, limit = 500): { events: FlintEvent[]; nextOffset: number; total: number } {
    return {
      events: this.events.slice(offset, offset + limit),
      nextOffset: Math.min(offset + limit, this.events.length),
      total: this.events.length,
    };
  }

  getLastSeq(): number {
    return this.events.length;
  }
}

class MockOrchestrator implements IAuditOrchestrator {
  private state: ReturnType<IAuditOrchestrator["getLeadWorkState"]> = "waiting_for_children";
  private readonly telemetrySnapshot = telemetry();

  constructor(
    readonly runId: string,
    private readonly eventBus: MockEventBus,
  ) {}

  getLeadWorkState(): ReturnType<IAuditOrchestrator["getLeadWorkState"]> {
    return this.state;
  }

  getAgents(): [] {
    return [];
  }

  getAgent(): undefined {
    return undefined;
  }

  getTelemetry(): TelemetrySnapshot {
    return this.telemetrySnapshot;
  }

  async start(): Promise<{ summary: string; reportPath: string }> {
    return { summary: "done", reportPath: "REPORT.md" };
  }

  deliverHumanPrompt = vi.fn(
    async (message: string, behavior: DeliveryBehavior = "steer", targetAgentId?: string) => ({
      targetAgentId: targetAgentId ?? "lead",
      behavior,
      delivered: behavior === "queue" ? "queued" as const : behavior === "interrupt" ? "interrupted" as const : "immediate_steer" as const,
    }),
  );

  cancelAgent = vi.fn(async (_agentId: string, _reason: string): Promise<boolean> => true);

  abort = vi.fn(async (reason: string): Promise<void> => {
    this.state = "aborted";
    this.eventBus.emit({ type: "run_aborted", reason });
  });
}

type StartedRun = Awaited<ReturnType<IFlintRunner["startAudit"]>> & {
  eventBus: MockEventBus;
  orchestrator: MockOrchestrator;
  repoPath: string;
};

function makeSummary(runId: string, auditDir: string, repoPath: string): RunSummary {
  const now = new Date().toISOString();
  return {
    runId,
    repoPath,
    auditDir,
    status: "completed",
    startedAt: now,
    updatedAt: now,
    freshRound: false,
    sameFamilyWarning: false,
    totalCostUsd: 1,
    budgetUsd: 5,
    factsCount: 0,
    claimsCount: 0,
    confirmedCount: 0,
    refutedCount: 0,
    envBlockedCount: 0,
    activeAgents: 0,
    queuedAgents: 0,
    isLive: false,
  };
}

class MockRunner implements IFlintRunner {
  readonly started = new Map<string, StartedRun>();
  readonly persisted: RunSummary[] = [];
  readonly details = new Map<string, RunDetail>();
  readonly freshRoundCalls: Array<{ auditDir: string; overrides?: Partial<StartRunRequest> }> = [];
  saved: FlintSavedConfig = createDefaultSavedConfig();
  private sequence = 0;

  constructor(private readonly root: string) {}

  startAudit = vi.fn(async (req: StartRunRequest): Promise<StartedRun> => {
    const runId = `run-${++this.sequence}`;
    return this.createRun(runId, path.join(this.root, runId), req.repoPath, Boolean(req.freshRound));
  });

  resumeAudit = vi.fn(async (auditDir: string): Promise<StartedRun> => {
    const previous = [...this.started.values()].find((run) => run.auditDir === auditDir);
    return this.createRun(previous?.runId ?? "resumed-run", auditDir, previous?.repoPath ?? this.root);
  });

  startFreshRound = vi.fn(async (auditDir: string, overrides?: Partial<StartRunRequest>): Promise<StartedRun> => {
    this.freshRoundCalls.push({ auditDir, overrides });
    const previous = [...this.started.values()].find((run) => run.auditDir === auditDir);
    const runId = `run-${++this.sequence}`;
    return this.createRun(
      runId,
      path.join(this.root, runId),
      overrides?.repoPath ?? previous?.repoPath ?? this.root,
      true,
    );
  });

  askClaim = vi.fn(async (_auditDir: string, claimId: string, question: string, role: "adversary" | "verifier" = "adversary") => ({
    id: "ask-1",
    question,
    role,
    agentId: "agent-ask",
    model: "mock-model",
    answer: `Answer for ${claimId}`,
    createdAt: new Date().toISOString(),
  }));

  verifyClaim = vi.fn(async (_auditDir: string, claimId: string): Promise<VerificationRecord> => ({
    claimId,
    verdict: "CONFIRMED",
    agentId: "agent-verifier",
    model: "mock-model",
    tier: "L1",
    replayPassed: true,
    summary: "Independently replayed",
    reportPath: `verified/${claimId}/REPORT.md`,
    createdAt: new Date().toISOString(),
  }));

  async inspectRunDir(auditDir: string): Promise<RunDetail | null> {
    return this.details.get(auditDir) ?? null;
  }

  async listPersistedRuns(): Promise<RunSummary[]> {
    return this.persisted;
  }

  async getDoctor(): Promise<DoctorReport> {
    return {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      staticSandboxBackend: "bwrap",
      dockerAvailable: true,
      bwrapAvailable: true,
      rgAvailable: true,
      fdAvailable: true,
      gitAvailable: true,
      heterogeneousReady: true,
      configuredProviders: [],
      checks: [{ name: "mock", status: "ok", detail: "ready" }],
    };
  }

  async getSavedConfig(): Promise<{ configPath: string; config: FlintSavedConfig }> {
    return { configPath: path.join(this.root, "config.yaml"), config: this.saved };
  }

  saveConfig = vi.fn(async (next: FlintSavedConfig): Promise<FlintSavedConfig> => {
    this.saved = next;
    return next;
  });

  getDefaultRunsDir(): string {
    return this.root;
  }

  private async createRun(runId: string, auditDir: string, repoPath: string, freshRound = false): Promise<StartedRun> {
    await fs.mkdir(auditDir, { recursive: true });
    await fs.writeFile(path.join(auditDir, "REPORT.md"), `# Report ${runId}`, "utf8");
    const eventBus = new MockEventBus(runId, auditDir);
    const orchestrator = new MockOrchestrator(runId, eventBus);
    const blackboard = {
      auditDir,
      listFacts: async () => [],
      listClaims: async () => [],
      listNotes: async () => [],
      readReport: async () => fs.readFile(path.join(auditDir, "REPORT.md"), "utf8"),
      loadRunMeta: async () => ({
        runId,
        auditDir,
        repoPath,
        startedAt: "2026-01-01T00:00:00.000Z",
        freshRound,
        config: { runId, auditDir, repoPath, freshRound, budgetUsd: 5 },
      }),
      readSafeFile: async (relPath: string) => ({
        relPath,
        content: await fs.readFile(path.join(auditDir, relPath), "utf8"),
      }),
    } as unknown as IBlackboardStore;
    const run: StartedRun = {
      runId,
      auditDir,
      repoPath,
      orchestrator,
      eventBus,
      blackboard,
      done: new Promise<{ summary: string; reportPath: string }>(() => undefined),
    };
    this.started.set(runId, run);
    return run;
  }
}

class WsCollector {
  private readonly messages: WsServerMessage[] = [];
  private readonly waiters = new Set<(message: WsServerMessage) => void>();

  constructor(socket: WebSocket) {
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as WsServerMessage;
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        this.waiters.delete(waiter);
        waiter(message);
      }
    });
  }

  waitFor(predicate: (message: WsServerMessage) => boolean): Promise<WsServerMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(listener);
        reject(new Error("Timed out waiting for WebSocket message"));
      }, 3000);
      const listener = (message: WsServerMessage): void => {
        if (!predicate(message)) {
          this.waiters.add(listener);
          return;
        }
        clearTimeout(timer);
        resolve(message);
      };
      this.waiters.add(listener);
    });
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("Flint control-plane server", () => {
  let root: string;
  let repoPath: string;
  let runner: MockRunner;
  let app: Awaited<ReturnType<typeof startFlintServer>>;
  let sockets: WebSocket[];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "flint-server-test-"));
    repoPath = path.join(root, "repo");
    await fs.mkdir(repoPath);
    runner = new MockRunner(root);
    sockets = [];
    app = await startFlintServer({
      host: "127.0.0.1",
      port: 0,
      runner,
      skillsDetector: async (dirs) => dirs.map((dir) => ({
        name: path.basename(dir),
        description: "Detected test skill",
        dirPath: dir,
        entryFile: "SKILL.md",
      })),
    });
  });

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function api(method: string, route: string, body?: unknown): Promise<{ status: number; body: any; headers: Headers }> {
    const response = await fetch(`${app.url}${route}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  async function startRun(): Promise<{ runId: string; auditDir: string; status: string }> {
    const response = await api("POST", "/api/runs", { repoPath });
    expect(response.status).toBe(201);
    return response.body;
  }

  it("serves health with local development CORS headers", async () => {
    const response = await fetch(`${app.url}/api/health`, { headers: { origin: "http://localhost:5173" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, version: "0.1.0" });
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  it("serves doctor diagnostics", async () => {
    const response = await api("GET", "/api/doctor");
    expect(response.status).toBe(200);
    expect(response.body.staticSandboxBackend).toBe("bwrap");
    expect(response.body.checks[0].name).toBe("mock");
  });

  it("returns saved config, provider catalog, and detected skills", async () => {
    runner.saved.skillsDirs = ["/skills/demo"];
    const response = await api("GET", "/api/config");
    expect(response.status).toBe(200);
    expect(response.body.configPath).toBe(path.join(root, "config.yaml"));
    expect(response.body.availableProviders.length).toBeGreaterThan(0);
    expect(response.body.detectedSkills).toEqual([
      { name: "demo", description: "Detected test skill", dirPath: "/skills/demo", entryFile: "SKILL.md" },
    ]);
  });

  it("validates and saves config updates", async () => {
    const next = structuredClone(runner.saved);
    next.budgetUsd = 9;
    const response = await api("PUT", "/api/config", next);
    expect(response.status).toBe(200);
    expect(response.body.config.budgetUsd).toBe(9);
    expect(runner.saveConfig).toHaveBeenCalledWith(next);

    // 0 means unlimited (opt-in cap disabled) and MUST be accepted!
    const unlimited = await api("PUT", "/api/config", { ...next, budgetUsd: 0, wallClockMinutes: 0 });
    expect(unlimited.status).toBe(200);
    expect(unlimited.body.config.budgetUsd).toBe(0);
    expect(unlimited.body.config.wallClockMinutes).toBe(0);

    const invalid = await api("PUT", "/api/config", { ...next, budgetUsd: -1 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toContain("budgetUsd");
  });

  it("rejects missing or non-directory repoPath values", async () => {
    const missing = await api("POST", "/api/runs", { repoPath: path.join(root, "missing") });
    expect(missing.status).toBe(400);
    const filePath = path.join(root, "not-a-directory");
    await fs.writeFile(filePath, "x");
    const file = await api("POST", "/api/runs", { repoPath: filePath });
    expect(file.status).toBe(400);
    expect(runner.startAudit).not.toHaveBeenCalled();
  });

  it("starts a run and returns live list, detail, events, and report", async () => {
    const started = await startRun();
    expect(started).toMatchObject({ runId: "run-1", status: "waiting_for_children" });

    const run = runner.started.get(started.runId)!;
    run.eventBus.emit({ type: "note_written", agentId: "agent-1", relPath: "notes/agent-1.md" });
    run.eventBus.emit({ type: "note_written", agentId: "agent-2", relPath: "notes/agent-2.md" });
    run.eventBus.emit({ type: "note_written", agentId: "agent-3", relPath: "notes/agent-3.md" });

    const list = await api("GET", "/api/runs");
    expect(list.body.runs).toHaveLength(1);
    expect(list.body.runs[0]).toMatchObject({ runId: started.runId, repoPath, isLive: true });

    const detail = await api("GET", `/api/runs/${started.runId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.summary.runId).toBe(started.runId);
    expect(detail.body.eventsCount).toBe(3);
    expect(detail.body.reportMarkdown).toBe(`# Report ${started.runId}`);

    const events = await api("GET", `/api/runs/${started.runId}/events?offset=1&limit=1`);
    expect(events.status).toBe(200);
    expect(events.body).toMatchObject({ nextOffset: 2, total: 3 });
    expect(events.body.events).toHaveLength(1);
    expect(events.body.events[0].seq).toBe(2);

    const report = await api("GET", `/api/runs/${started.runId}/report`);
    expect(report.body).toEqual({ markdown: `# Report ${started.runId}` });
  });

  it("merges live and persisted runs and reads persisted event pages", async () => {
    await startRun();
    const auditDir = path.join(root, "historical");
    await fs.mkdir(auditDir);
    const summary = makeSummary("historical", auditDir, repoPath);
    runner.persisted.push(summary);
    runner.details.set(auditDir, {
      summary,
      telemetry: telemetry(),
      agents: [],
      facts: [],
      claims: [],
      notes: [],
      reportMarkdown: "# Historical",
      eventsCount: 3,
    });
    const events = [
      { seq: 1, ts: "2026-01-01T00:00:00.000Z", runId: "historical", type: "run_failed", error: "one" },
      { seq: 2, ts: "2026-01-01T00:00:01.000Z", runId: "historical", type: "run_failed", error: "two" },
      { seq: 3, ts: "2026-01-01T00:00:02.000Z", runId: "historical", type: "run_failed", error: "three" },
    ];
    await fs.writeFile(path.join(auditDir, "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n"));

    const list = await api("GET", "/api/runs");
    expect(list.body.runs.map((run: RunSummary) => run.runId).sort()).toEqual(["historical", "run-1"]);
    const detail = await api("GET", "/api/runs/historical");
    expect(detail.body.reportMarkdown).toBe("# Historical");
    const page = await api("GET", "/api/runs/historical/events?offset=1&limit=1");
    expect(page.body).toMatchObject({ nextOffset: 2, total: 3 });
    expect(page.body.events[0].error).toBe("two");
  });

  it.each(["queue", "steer", "interrupt"] as const)("delivers %s human prompts", async (behavior) => {
    const started = await startRun();
    const response = await api("POST", `/api/runs/${started.runId}/steer`, {
      message: `Use ${behavior}`,
      behavior,
      targetAgentId: "agent-7",
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, behavior, targetAgentId: "agent-7" });
    expect(runner.started.get(started.runId)!.orchestrator.deliverHumanPrompt).toHaveBeenCalledWith(
      `Use ${behavior}`,
      behavior,
      "agent-7",
    );
  });

  it("cancels agents and aborts live runs", async () => {
    const started = await startRun();
    const run = runner.started.get(started.runId)!;
    const cancelled = await api("POST", `/api/runs/${started.runId}/agents/agent-1/cancel`, { reason: "redundant" });
    expect(cancelled.body).toEqual({ ok: true });
    expect(run.orchestrator.cancelAgent).toHaveBeenCalledWith("agent-1", "redundant");

    const aborted = await api("POST", `/api/runs/${started.runId}/abort`, { reason: "operator stop" });
    expect(aborted.body).toEqual({ ok: true });
    expect(run.orchestrator.abort).toHaveBeenCalledWith("operator stop");
    expect(run.orchestrator.getLeadWorkState()).toBe("aborted");
  });

  it("rejects resume/fresh-round with 409 while live, and succeeds once run is inactive", async () => {
    const started = await startRun();

    // P1-4: Active run must reject concurrent resume / fresh-round with 409
    const busyResume = await api("POST", `/api/runs/${started.runId}/resume`);
    expect(busyResume.status).toBe(409);
    const busyFresh = await api("POST", `/api/runs/${started.runId}/fresh-round`, { budgetUsd: 12 });
    expect(busyFresh.status).toBe(409);

    // Once aborted, resume succeeds
    await api("POST", `/api/runs/${started.runId}/abort`, { reason: "pause for resume" });
    const resumed = await api("POST", `/api/runs/${started.runId}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.runId).toBe(started.runId);
    expect(runner.resumeAudit).toHaveBeenCalledWith(started.auditDir);

    // Abort resumed run, then fresh-round succeeds with overrides
    await api("POST", `/api/runs/${started.runId}/abort`, { reason: "pause for fresh round" });
    const fresh = await api("POST", `/api/runs/${started.runId}/fresh-round`, { budgetUsd: 12 });
    expect(fresh.status).toBe(200);
    expect(fresh.body.runId).not.toBe(started.runId);
    expect(runner.freshRoundCalls[0]).toEqual({ auditDir: started.auditDir, overrides: { budgetUsd: 12 } });
  });

  it("asks claims and returns verification records", async () => {
    const started = await startRun();
    const asked = await api("POST", `/api/runs/${started.runId}/claims/C-001/ask`, {
      question: "What proves reachability?",
      role: "verifier",
    });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ claimId: "C-001", entry: { role: "verifier", answer: "Answer for C-001" } });
    expect(runner.askClaim).toHaveBeenCalledWith(started.auditDir, "C-001", "What proves reachability?", "verifier");

    const verified = await api("POST", `/api/runs/${started.runId}/claims/C-001/verify`);
    expect(verified.status).toBe(200);
    expect(verified.body.verification).toMatchObject({ claimId: "C-001", verdict: "CONFIRMED", replayPassed: true });
  });

  it("reads valid blackboard files and blocks traversal and missing files", async () => {
    const started = await startRun();
    await fs.mkdir(path.join(started.auditDir, "facts"));
    await fs.writeFile(path.join(started.auditDir, "facts", "F-001.md"), "fact content", "utf8");

    const valid = await api("GET", `/api/runs/${started.runId}/blackboard/file?path=${encodeURIComponent("facts/F-001.md")}`);
    expect(valid.status).toBe(200);
    expect(valid.body).toEqual({ relPath: "facts/F-001.md", content: "fact content" });

    const traversal = await api("GET", `/api/runs/${started.runId}/blackboard/file?path=${encodeURIComponent("../../etc/passwd")}`);
    expect(traversal.status).toBe(403);
    expect(traversal.body.error).toContain("traversal");

    const absolute = await api("GET", `/api/runs/${started.runId}/blackboard/file?path=${encodeURIComponent("/etc/passwd")}`);
    expect(absolute.status).toBe(403);

    const missing = await api("GET", `/api/runs/${started.runId}/blackboard/file?path=facts%2Fmissing.md`);
    expect(missing.status).toBe(404);
  });

  it("does not expose host filesystem browsing (/api/fs/browse returns 404)", async () => {
    const response = await api("POST", "/api/fs/browse", { path: root });
    expect(response.status).toBe(404);
  });

  it("imports zip/tar.gz archives safely, blocks zip-slip & symlinks, runs by projectId, and cleans up workspaces on delete", async () => {
    const execFileAsync = promisify(execFile);
    const zipPath = path.join(root, "sample.zip");
    const tgzPath = path.join(root, "sample.tar.gz");
    const slipZipPath = path.join(root, "slip.zip");
    const symlinkZipPath = path.join(root, "symlink.zip");

    // Generate valid zip (with GitHub-style single top-level dir), tar.gz, zip-slip, and symlink zip via python3
    await execFileAsync("python3", [
      "-c",
      `
import zipfile, tarfile, io, sys, stat
zip_path, tgz_path, slip_path, sym_path = sys.argv[1:5]

with zipfile.ZipFile(zip_path, "w") as zf:
    zf.writestr("acme-app-main/src/index.ts", "export const ok = true;\\n")
    zf.writestr("acme-app-main/package.json", '{"name":"acme-app"}')

with tarfile.open(tgz_path, "w:gz") as tf:
    data = b"print('hello')\\n"
    info = tarfile.TarInfo("pkg-v1/main.py")
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))

with zipfile.ZipFile(slip_path, "w") as zf:
    zf.writestr("../../escaped.txt", "pwned")

with zipfile.ZipFile(sym_path, "w") as zf:
    zi = zipfile.ZipInfo("repo/link")
    zi.create_system = 3
    zi.external_attr = (stat.S_IFLNK | 0o777) << 16
    zf.writestr(zi, "/etc/passwd")
`,
      zipPath,
      tgzPath,
      slipZipPath,
      symlinkZipPath,
    ]);

    // 1. Valid ZIP upload -> unwrapped cleanly & starts run by projectId
    const zipBytes = await fs.readFile(zipPath);
    const zipRes = await fetch(
      `${app.url}/api/projects/import-archive?filename=${encodeURIComponent("acme-app.zip")}&name=${encodeURIComponent("Acme App")}&sourceType=archive`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: zipBytes,
      },
    );
    expect(zipRes.status).toBe(201);
    const zipBody = (await zipRes.json()) as { project: { id: string; name: string; repoPath: string; sourceType: string; fileCount: number } };
    expect(zipBody.project).toMatchObject({
      name: "Acme App",
      sourceType: "archive",
      fileCount: 2,
    });
    const unwrappedFile = await fs.readFile(path.join(zipBody.project.repoPath, "src", "index.ts"), "utf8");
    expect(unwrappedFile).toContain("export const ok = true;");

    // Start run via projectId (no host repoPath required from client)
    const runRes = await api("POST", "/api/runs", { projectId: zipBody.project.id });
    expect(runRes.status).toBe(201);
    expect(runner.startAudit.mock.calls.at(-1)?.[0]?.repoPath).toBe(zipBody.project.repoPath);

    // Delete managed project -> cleans up managed workspace directory on disk
    const delRes = await api("DELETE", `/api/projects/${zipBody.project.id}`);
    expect(delRes.status).toBe(200);
    await expect(fs.stat(zipBody.project.repoPath)).rejects.toThrow();

    // 2. Valid tar.gz upload (folder upload sourceType=upload)
    const tgzBytes = await fs.readFile(tgzPath);
    const tgzRes = await fetch(
      `${app.url}/api/projects/import-archive?filename=${encodeURIComponent("pkg.tar.gz")}&sourceType=upload`,
      {
        method: "POST",
        headers: { "content-type": "application/gzip" },
        body: tgzBytes,
      },
    );
    expect(tgzRes.status).toBe(201);
    const tgzBody = (await tgzRes.json()) as { project: { sourceType: string; repoPath: string; fileCount: number } };
    expect(tgzBody.project).toMatchObject({ sourceType: "upload", fileCount: 1 });
    expect(await fs.readFile(path.join(tgzBody.project.repoPath, "main.py"), "utf8")).toContain("hello");

    // 3. Zip-Slip attack blocked with 400
    const slipRes = await fetch(`${app.url}/api/projects/import-archive?filename=slip.zip`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: await fs.readFile(slipZipPath),
    });
    expect(slipRes.status).toBe(400);

    // 4. Symlink inside archive blocked with 400
    const symRes = await fetch(`${app.url}/api/projects/import-archive?filename=symlink.zip`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: await fs.readFile(symlinkZipPath),
    });
    expect(symRes.status).toBe(400);

    // 5. Rejects non-binary Content-Type (CSRF guard)
    const badCtRes = await fetch(`${app.url}/api/projects/import-archive?filename=acme.zip`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not-a-zip",
    });
    expect(badCtRes.status).toBe(415);
  });

  it("validates Git import protocol and rejects flag injection / file:// URLs", async () => {
    const fileProto = await api("POST", "/api/projects/import-git", {
      repoUrl: "file:///etc/passwd",
    });
    expect(fileProto.status).toBe(400);

    const sshProto = await api("POST", "/api/projects/import-git", {
      repoUrl: "ssh://git@github.com/org/repo.git",
    });
    expect(sshProto.status).toBe(400);

    const flagInject = await api("POST", "/api/projects/import-git", {
      repoUrl: "--upload-pack=sh",
    });
    expect(flagInject.status).toBe(400);

    const badBranch = await api("POST", "/api/projects/import-git", {
      repoUrl: "https://github.com/org/repo.git",
      branch: "--config=core.sshCommand=id",
    });
    expect(badBranch.status).toBe(400);
  });

  it("serves static assets and SPA fallback routes", async () => {
    const staticDir = path.join(root, "dist");
    await fs.mkdir(path.join(staticDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<html>Flint</html>");
    await fs.writeFile(path.join(staticDir, "assets", "app.js"), "console.log('flint')");
    const staticApp = await startFlintServer({ port: 0, runner, staticDir });
    try {
      const asset = await fetch(`${staticApp.url}/assets/app.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain("text/javascript");
      expect(await asset.text()).toContain("console.log");
      const fallback = await fetch(`${staticApp.url}/runs/run-42`);
      expect(fallback.status).toBe(200);
      expect(await fallback.text()).toBe("<html>Flint</html>");
    } finally {
      await staticApp.close();
    }
  });

  it("streams hello, snapshot, live events, runs_updated, and pong over WebSocket", async () => {
    const started = await startRun();
    const socket = new WebSocket(`${app.url.replace("http://", "ws://")}/ws`);
    sockets.push(socket);
    const collector = new WsCollector(socket);
    await once(socket, "open");

    const hello = await collector.waitFor((message) => message.type === "hello");
    expect(hello).toEqual({ type: "hello", version: "0.1.0" });

    socket.send(JSON.stringify({ type: "subscribe", runId: started.runId }));
    const snapshot = await collector.waitFor((message) => message.type === "snapshot");
    expect(snapshot).toMatchObject({ type: "snapshot", runId: started.runId, detail: { summary: { runId: started.runId } } });

    runner.started.get(started.runId)!.eventBus.emit({ type: "note_written", agentId: "agent-ws", relPath: "notes/agent-ws.md" });
    const event = await collector.waitFor((message) => message.type === "event");
    expect(event).toMatchObject({
      type: "event",
      runId: started.runId,
      event: { type: "note_written", agentId: "agent-ws", seq: 1 },
    });

    socket.send(JSON.stringify({ type: "ping" }));
    expect(await collector.waitFor((message) => message.type === "pong")).toEqual({ type: "pong" });

    await startRun();
    const updated = await collector.waitFor((message) => message.type === "runs_updated");
    expect(updated).toMatchObject({ type: "runs_updated" });
    if (updated.type !== "runs_updated") throw new Error("Expected runs_updated");
    expect(updated.runs.map((run) => run.runId)).toContain("run-2");

    const close = once(socket, "close");
    socket.close();
    await close;
  });

  it("supports auto-subscription with the runId query parameter", async () => {
    const started = await startRun();
    const socket = new WebSocket(`${app.url.replace("http://", "ws://")}/ws?runId=${started.runId}`);
    sockets.push(socket);
    const collector = new WsCollector(socket);
    await once(socket, "open");
    expect(await collector.waitFor((message) => message.type === "hello")).toMatchObject({ version: "0.1.0" });
    expect(await collector.waitFor((message) => message.type === "snapshot")).toMatchObject({ runId: started.runId });
  });

  it("keeps API error responses bounded and JSON-shaped", async () => {
    const invalidJson = await fetch(`${app.url}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: "Invalid JSON request body" });

    const missing = await api("GET", "/api/runs/not-found");
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: "Run not found" });
    await wait(0);
  });

  it("supports Projects CRUD and live run stat aggregation", async () => {
    const demoRepo = path.join(root, "demo-repo");
    await fs.mkdir(demoRepo, { recursive: true });
    const createRes = await api("POST", "/api/projects", {
      name: "Demo Repo",
      repoPath: demoRepo,
      businessContextText: "/internal is VPN only",
      defaultBudgetUsd: 8,
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.project).toMatchObject({
      name: "Demo Repo",
      businessContextText: "/internal is VPN only",
      defaultBudgetUsd: 8,
    });
    const projId = createRes.body.project.id as string;

    const listRes = await api("GET", "/api/projects");
    expect(listRes.status).toBe(200);
    expect(listRes.body.projects.some((p: { id: string }) => p.id === projId)).toBe(true);

    const updRes = await api("PUT", `/api/projects/${projId}`, { name: "Demo Repo v2" });
    expect(updRes.status).toBe(200);
    expect(updRes.body.project.name).toBe("Demo Repo v2");

    const delRes = await api("DELETE", `/api/projects/${projId}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ ok: true });
  });

  it("manages Providers with 0600 secrets vault without echoing plaintext API keys", async () => {
    const initial = await api("GET", "/api/providers");
    expect(initial.status).toBe(200);
    expect(Array.isArray(initial.body.providers)).toBe(true);

    const saveRes = await api("PUT", "/api/providers", {
      providers: [
        {
          id: "custom-ds",
          name: "DeepSeek Custom",
          provider: "deepseek",
          api: "openai-completions",
          baseUrl: "https://api.deepseek.com/v1",
          apiKeyEnv: "DEEPSEEK_API_KEY",
          models: ["deepseek-flash"],
          enabled: true,
          apiKey: "sk-supersecret-test-9999",
        },
      ],
    });
    expect(saveRes.status).toBe(200);
    const saved = saveRes.body.providers[0];
    expect(saved.hasApiKey).toBe(true);
    expect(saved.apiKeySource).toBe("vault");
    expect(saved.apiKeyMasked).toContain("••••");
    expect(JSON.stringify(saveRes.body)).not.toContain("sk-supersecret-test-9999");

    // Verify 0600 secrets.json was written and config.yaml does NOT hold plaintext
    const secretsStat = await fs.stat(path.join(root, "secrets.json"));
    expect(secretsStat.mode & 0o777).toBe(0o600);
    expect(JSON.stringify(runner.saved)).not.toContain("sk-supersecret-test-9999");
  });

  it("supports Agent Skills create/read/toggle/delete and blocks path traversal", async () => {
    const createRes = await api("POST", "/api/skills", {
      slug: "ssrf-check",
      content: "---\nname: ssrf-check\ndescription: SSRF audit checklist\n---\n# SSRF\nCheck redirects.",
    });
    expect(createRes.status).toBe(201);
    const skill = createRes.body.skills.find((s: { slug: string }) => s.slug === "ssrf-check");
    expect(skill).toMatchObject({ name: "ssrf-check", source: "managed", editable: true, enabled: true });

    const readRes = await api("GET", `/api/skills/file?path=${encodeURIComponent(skill.entryFile)}`);
    expect(readRes.status).toBe(200);
    expect(readRes.body.content).toContain("Check redirects.");

    const escapeRes = await api("GET", `/api/skills/file?path=${encodeURIComponent("/etc/passwd")}`);
    expect(escapeRes.status).toBe(403);

    const toggleRes = await api("PUT", "/api/skills/settings", {
      disabledSkills: [skill.id],
    });
    expect(toggleRes.status).toBe(200);
    expect(toggleRes.body.skills.find((s: { slug: string }) => s.slug === "ssrf-check")?.enabled).toBe(false);

    const delRes = await api("DELETE", "/api/skills/ssrf-check");
    expect(delRes.status).toBe(200);
    expect(delRes.body.skills.some((s: { slug: string }) => s.slug === "ssrf-check")).toBe(false);
  });

  it("supports Agent Chat session create, list, read, agentRole/thinkingLevel validation, and delete", async () => {
    const created = await api("POST", "/api/chats", {
      title: "鉴权排查",
      agentRole: "adversary",
      thinkingLevel: "xhigh",
    });
    expect(created.status).toBe(201);
    const chatId = created.body.session.id as string;
    expect(created.body.session.agentRole).toBe("adversary");
    expect(created.body.session.thinkingLevel).toBe("xhigh");

    const badRole = await api("POST", "/api/chats", { agentRole: "unknown-role" });
    expect(badRole.status).toBe(400);

    const badThinking = await api("POST", "/api/chats", { thinkingLevel: "ultra" });
    expect(badThinking.status).toBe(400);

    const listed = await api("GET", "/api/chats");
    expect(listed.status).toBe(200);
    expect(
      listed.body.sessions.some(
        (s: { id: string; agentRole: string; thinkingLevel?: string }) =>
          s.id === chatId && s.agentRole === "adversary" && s.thinkingLevel === "xhigh",
      ),
    ).toBe(true);

    const detail = await api("GET", `/api/chats/${chatId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.session.title).toBe("鉴权排查");
    expect(detail.body.session.agentRole).toBe("adversary");
    expect(detail.body.session.thinkingLevel).toBe("xhigh");

    const del = await api("DELETE", `/api/chats/${chatId}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
  });

  it("persists non-polluting Side Chat focusAgentId and focusClaimId scopes and validates them", async () => {
    const started = await startRun();

    const agentSideChat = await api("POST", "/api/chats", {
      title: "节点侧边追问",
      agentRole: "investigator",
      runId: started.runId,
      focusAgentId: "ver-13",
    });
    expect(agentSideChat.status).toBe(201);
    expect(agentSideChat.body.session.focusAgentId).toBe("ver-13");
    expect(agentSideChat.body.session.focusClaimId).toBeUndefined();

    const claimSideChat = await api("POST", "/api/chats", {
      title: "漏洞侧边追问",
      agentRole: "adversary",
      runId: started.runId,
      focusClaimId: "C-002",
    });
    expect(claimSideChat.status).toBe(201);
    expect(claimSideChat.body.session.focusClaimId).toBe("C-002");

    const badFocusAgent = await api("POST", "/api/chats", { focusAgentId: 123 });
    expect(badFocusAgent.status).toBe(400);

    const badFocusClaim = await api("POST", "/api/chats", { focusClaimId: { id: "C-002" } });
    expect(badFocusClaim.status).toBe(400);

    const listed = await api("GET", "/api/chats");
    expect(listed.status).toBe(200);
    expect(
      listed.body.sessions.some(
        (s: { id: string; runId?: string; focusAgentId?: string }) =>
          s.id === agentSideChat.body.session.id &&
          s.runId === started.runId &&
          s.focusAgentId === "ver-13",
      ),
    ).toBe(true);
    expect(
      listed.body.sessions.some(
        (s: { id: string; runId?: string; focusClaimId?: string }) =>
          s.id === claimSideChat.body.session.id &&
          s.runId === started.runId &&
          s.focusClaimId === "C-002",
      ),
    ).toBe(true);

    const fetched = await api("GET", `/api/chats/${claimSideChat.body.session.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.session.focusClaimId).toBe("C-002");

    // Bad excerpt type on message send must be rejected with 400
    const badExcerpt = await api("POST", `/api/chats/${claimSideChat.body.session.id}/messages`, {
      content: "检查一下",
      excerpt: 42,
    });
    expect(badExcerpt.status).toBe(400);
  });

  it("serves per-agent coalesced execution trace and pricing catalog status", async () => {
    const started = await startRun();
    const bus = runner.started.get(started.runId)!.eventBus;
    bus.emit({ type: "agent_thinking_delta", agentId: "inv-1", delta: "Checking " });
    bus.emit({ type: "agent_thinking_delta", agentId: "inv-1", delta: "auth guard" });
    bus.emit({ type: "agent_tool_start", agentId: "inv-1", toolName: "grep", argsPreview: '{"pattern":"daemon.manage"}' });
    bus.emit({ type: "agent_tool_end", agentId: "inv-1", toolName: "grep", isError: false, resultPreview: "session.ts:42" });
    bus.emit({ type: "agent_text_delta", agentId: "inv-1", delta: "Found issue." });

    const traceRes = await api("GET", `/api/runs/${started.runId}/agents/inv-1/trace`);
    expect(traceRes.status).toBe(200);
    expect(traceRes.body.agentId).toBe("inv-1");
    expect(traceRes.body.items).toHaveLength(3);
    expect(traceRes.body.items[0]).toMatchObject({ kind: "thinking", text: "Checking auth guard" });
    expect(traceRes.body.items[1]).toMatchObject({ kind: "tool", toolName: "grep", done: true, resultPreview: "session.ts:42" });
    expect(traceRes.body.items[2]).toMatchObject({ kind: "text", text: "Found issue." });

    const pricingStatus = await api("GET", "/api/pricing/status");
    expect(pricingStatus.status).toBe(200);
    expect(typeof pricingStatus.body.cached).toBe("boolean");
  });
});
