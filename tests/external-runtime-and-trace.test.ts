import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DockerVerifierRuntime,
  parseExtraRoMountSpec,
  parseVerifyEnvFile,
  validateExternalVerifyNetwork,
  validateExtraRoMounts,
  validateVerifyEnvEntries,
} from "../src/sandbox/docker.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { appendLosslessTraceEntry, resolveAgentTracePath } from "../src/session/pi-session.js";
import { collectFolderFromFileList } from "../web/src/lib/zip.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("External Prebuilt Verification Runtime security & helpers", () => {
  it("parses raw KEY=VALUE and dotenv-quoted --verify-env-file lines", async () => {
    const dir = await makeTempDir("flint-envfile-");
    const envFile = path.join(dir, "audit.env");
    await fs.writeFile(
      envFile,
      [
        "# comment line",
        "",
        "AUDIT_TARGET_URL=http://127.0.0.1:26100",
        'AUDIT_ROLES="{\\"user\\":{\\"pass\\":\\"abc\\"}}"',
        "export AUDIT_MARKER_0='mark-123'",
        'AUDIT_RAW_JSON={"a":1,"b":"two"}',
      ].join("\n"),
      "utf8",
    );

    const parsed = await parseVerifyEnvFile(envFile);
    expect(parsed).toEqual({
      AUDIT_TARGET_URL: "http://127.0.0.1:26100",
      AUDIT_ROLES: '{"user":{"pass":"abc"}}',
      AUDIT_MARKER_0: "mark-123",
      AUDIT_RAW_JSON: '{"a":1,"b":"two"}',
    });
  });

  it("blocks LLM/cloud credential env keys, stored secrets, and control chars in --verify-env", () => {
    expect(() =>
      validateVerifyEnvEntries({ ANTHROPIC_API_KEY: "sk-ant-1234567890" }),
    ).toThrow(/Security boundary violation/);

    expect(() =>
      validateVerifyEnvEntries({ CUSTOM_SECRET_KEY: "anything" }),
    ).toThrow(/Security boundary violation/);

    expect(() =>
      validateVerifyEnvEntries({ AUDIT_NOTE: "sk-live-secret-99999" }, ["sk-live-secret-99999"]),
    ).toThrow(/stored Flint provider secret/);

    expect(() =>
      validateVerifyEnvEntries({ AUDIT_BAD: "line1\nline2" }),
    ).toThrow(/control characters/);

    const ok = validateVerifyEnvEntries(
      {
        AUDIT_TARGET_URL: "http://127.0.0.1:26100",
        AUDIT_ROLES: '{"admin":{"password":"test-app-password"}}',
        SNAPSHOT_SRC: "/repo",
      },
      ["sk-live-secret-99999"],
    );
    expect(ok.AUDIT_TARGET_URL).toBe("http://127.0.0.1:26100");
    expect(ok.SNAPSHOT_SRC).toBe("/repo");
  });

  it("restricts --extra-ro-mount targets strictly to /env/...", async () => {
    const dir = await makeTempDir("flint-extramount-");
    const toolsDir = path.join(dir, "tools");
    await fs.mkdir(toolsDir, { recursive: true });

    expect(() => parseExtraRoMountSpec(`${toolsDir}:/repo/tools`)).toThrow(/\/env\//);
    expect(() => parseExtraRoMountSpec(`${toolsDir}:/etc/passwd`)).toThrow(/\/env\//);
    expect(() => parseExtraRoMountSpec(`${toolsDir}:/env/../repo`)).toThrow(/\/env\//);

    const spec = parseExtraRoMountSpec(`${toolsDir}:/env/tools`);
    expect(spec.containerPath).toBe("/env/tools");

    const resolved = await validateExtraRoMounts([spec]);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].containerPath).toBe("/env/tools");
    expect(resolved[0].hostReal).toBe(await fs.realpath(toolsDir));

    await expect(validateExtraRoMounts([spec, spec])).rejects.toThrow(/Duplicate/);
  });

  it("validates --verify-network against host/bridge/non-internal networks and container:<id>", async () => {
    expect(await validateExternalVerifyNetwork("none")).toBe("none");
    await expect(validateExternalVerifyNetwork("host")).rejects.toThrow(/forbidden/);
    await expect(validateExternalVerifyNetwork("bridge")).rejects.toThrow(/forbidden/);

    // Plain internal network allowed; non-internal rejected
    expect(
      await validateExternalVerifyNetwork("cp-net-1", async (args) => {
        expect(args).toEqual(["network", "inspect", "--format", "{{.Internal}}", "cp-net-1"]);
        return "true";
      }),
    ).toBe("cp-net-1");

    await expect(
      validateExternalVerifyNetwork("public-net", async () => "false"),
    ).rejects.toThrow(/not an internal/);

    // container:<id> allowed ONLY when running and ALL attached networks have Internal=true
    expect(
      await validateExternalVerifyNetwork("container:cp-netbox", async (args) => {
        if (args[0] === "inspect") return 'true\tcp-net-1\t{"cp-net-1":{}}';
        if (args[0] === "network" && args[4] === "cp-net-1") return "true";
        return "false";
      }),
    ).toBe("container:cp-netbox");

    await expect(
      validateExternalVerifyNetwork("container:leaky-box", async (args) => {
        if (args[0] === "inspect") return 'true\tcp-net-1\t{"cp-net-1":{},"bridge":{}}';
        if (args[0] === "network" && args[4] === "cp-net-1") return "true";
        return "false";
      }),
    ).rejects.toThrow(/non-internal network "bridge"/);

    await expect(
      validateExternalVerifyNetwork("container:host-box", async () => 'true\thost\t{"host":{}}'),
    ).rejects.toThrow(/forbidden NetworkMode "host"/);
  });

  it("exposes /env/... read-only mounts in FlintOperations without host-path leakage or write access", async () => {
    const dir = await makeTempDir("flint-ops-env-");
    const repoDir = path.join(dir, "repo");
    const auditDir = path.join(dir, "audit");
    const envDocsDir = path.join(dir, "cp-docs");
    await Promise.all([
      fs.mkdir(repoDir, { recursive: true }),
      fs.mkdir(auditDir, { recursive: true }),
      fs.mkdir(envDocsDir, { recursive: true }),
    ]);
    await fs.writeFile(path.join(envDocsDir, "BUILD.md"), "build guide\n", "utf8");
    const realDocs = await fs.realpath(envDocsDir);

    const ops = await createFlintOperations({
      agentId: "ver-1",
      role: "verifier",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      extraRoMounts: [{ hostReal: realDocs, containerPath: "/env/docs" }],
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
      sandboxMode: "docker",
      claimId: "C-001",
    });

    const resolved = ops.resolveVirtualPath("/env/docs/BUILD.md");
    expect(resolved).toBe(path.join(realDocs, "BUILD.md"));
    const buf = await ops.read.readFile("/env/docs/BUILD.md");
    expect(buf.toString("utf8")).toBe("build guide\n");
    expect(ops.toVirtualDisplay(`Error at ${realDocs}/BUILD.md`)).toBe("Error at /env/docs/BUILD.md");

    await expect(ops.write.writeFile("/env/docs/pwn.txt", "nope")).rejects.toThrow(/strictly read-only/);
  });
});

describe("Lossless per-agent trace logging", () => {
  it("writes untruncated tool args and results under /audit/logs/trace/<agentId>.jsonl", async () => {
    const auditDir = await makeTempDir("flint-trace-");
    const tracePath = resolveAgentTracePath(auditDir, "inv-1");
    const bigPayload = "X".repeat(32_768);

    appendLosslessTraceEntry(tracePath, {
      type: "tool_start",
      agentId: "inv-1",
      toolName: "write",
      args: { path: "/audit/claims/C-001.md", content: bigPayload },
    });
    appendLosslessTraceEntry(tracePath, {
      type: "tool_end",
      agentId: "inv-1",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: bigPayload }] },
    });

    const lines = (await fs.readFile(tracePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].args.content).toBe(bigPayload);
    expect(lines[1].result.content[0].text).toBe(bigPayload);
  });
});

describe("Frontend zip folder collector (no hardcoded dependency/build directory blacklist)", () => {
  it("preserves vendor/, dist/, build/, node_modules/ while still skipping .git and OS metadata", () => {
    const makeFakeFile = (relPath: string) =>
      Object.assign(new File(["data"], path.basename(relPath)), {
        webkitRelativePath: relPath,
      });

    const picked = collectFolderFromFileList([
      makeFakeFile("proj/src/index.ts"),
      makeFakeFile("proj/vendor/lib/parser.c"),
      makeFakeFile("proj/build/Makefile"),
      makeFakeFile("proj/dist/app.js"),
      makeFakeFile("proj/.git/HEAD"),
      makeFakeFile("proj/.DS_Store"),
      makeFakeFile("proj/Thumbs.db"),
    ]);

    const paths = picked.entries.map((e) => e.relPath);
    expect(paths).toEqual([
      "proj/src/index.ts",
      "proj/vendor/lib/parser.c",
      "proj/build/Makefile",
      "proj/dist/app.js",
    ]);
    expect(picked.skippedCount).toBe(3);
  });
});

describe("DockerVerifierRuntime external image/network lifecycle (live Docker)", () => {
  it("runs Verifier & Replay on external image + --internal network and never deletes them on cleanup", async () => {
    // Skip gracefully if Docker daemon or alpine image isn't available locally
    let baseImg = "";
    for (const candidate of ["alpine:3.20", "node:22-slim", "ubuntu:24.04"]) {
      const ok = await execFileAsync("docker", ["image", "inspect", "--format", "{{.Id}}", candidate], {
        timeout: 10_000,
      })
        .then(() => true)
        .catch(() => false);
      if (ok) {
        baseImg = candidate;
        break;
      }
    }
    if (!baseImg) return;

    const dir = await makeTempDir("flint-ext-docker-");
    const repoDir = path.join(dir, "repo");
    const auditDir = path.join(dir, "audit");
    const auxDir = path.join(dir, "aux");
    await Promise.all([
      fs.mkdir(repoDir, { recursive: true }),
      fs.mkdir(auditDir, { recursive: true }),
      fs.mkdir(auxDir, { recursive: true }),
    ]);
    await fs.writeFile(path.join(auxDir, "helper.txt"), "aux-marker-ok", "utf8");

    const extNet = `flint-test-extnet-${Date.now()}`;
    await execFileAsync("docker", ["network", "create", "--internal", extNet], { timeout: 15_000 });

    const runtime = new DockerVerifierRuntime({
      runId: `ext-test-${Date.now()}`,
      repoPath: repoDir,
      auditDir,
      externalVerifyImage: baseImg,
      externalVerifyNetwork: extNet,
      externalVerifyEnv: { FLINT_EXT_MARKER: "hello-external-env" },
      extraRoMounts: await validateExtraRoMounts([{ hostPath: auxDir, containerPath: "/env/aux" }]),
      verifySeccompUnconfined: true,
    });

    try {
      const profile = await runtime.initializeExternalRuntime();
      expect(profile?.status).toBe("ready");
      expect(profile?.buildKind).toBe("external");
      expect(runtime.formatRuntimeProfilesIndex()).toContain(baseImg);

      const chunks: Buffer[] = [];
      const execRes = await runtime.execVerifierCommand({
        claimId: "C-001",
        agentId: "ver-1",
        command: 'echo "$FLINT_EXT_MARKER|$(cat /env/aux/helper.txt)"',
        onData: (c) => chunks.push(c),
      });
      expect(execRes.exitCode).toBe(0);
      expect(Buffer.concat(chunks).toString("utf8")).toContain("hello-external-env|aux-marker-ok");

      const claimDir = path.join(auditDir, "verified", "C-001");
      await fs.mkdir(claimDir, { recursive: true });
      await fs.writeFile(
        path.join(claimDir, "poc.sh"),
        '#!/bin/sh\n[ "$FLINT_EXT_MARKER" = "hello-external-env" ] && [ "$(cat /env/aux/helper.txt)" = "aux-marker-ok" ]\n',
        { mode: 0o755 },
      );

      const replay = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "verified/C-001/poc.sh",
        command: "sh /audit/verified/C-001/poc.sh",
      });
      expect(replay.passed).toBe(true);
    } finally {
      await runtime.cleanup();
      // External image & external network MUST still exist after runtime.cleanup()!
      const imgStillThere = await execFileAsync("docker", ["image", "inspect", baseImg], { timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      const netStillThere = await execFileAsync("docker", ["network", "inspect", extNet], { timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      await execFileAsync("docker", ["network", "rm", extNet], { timeout: 10_000 }).catch(() => {});
      expect(imgStillThere).toBe(true);
      expect(netStillThere).toBe(true);
    }
  }, 60_000);
});
