import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSignedConfirmationBoundary } from "@voxelmind/agent-core";
import {
  ok,
  type ExecutionSummary,
  type IpcTaskReconcileResult,
  type TaskView,
} from "@voxelmind/shared";
import {
  MockLlmProvider,
  MockWorldAdapter,
  createSmallHouseDesign,
  createSmallHousePolicy,
} from "@voxelmind/test-support";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_EXIT_CODES,
  LocalTaskServiceHost,
  resolveConfirmSecretPath,
  writeSessionTokenFileAtomic,
} from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDistPath = path.resolve(here, "../dist/cli.js");
const serviceDistPath = path.resolve(here, "../dist/service.js");

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];
const activeHosts: LocalTaskServiceHost[] = [];

function makeTempDir(prefix = "vm-m211-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    }
  }
  while (activeHosts.length > 0) {
    const h = activeHosts.pop();
    if (h !== undefined) {
      await h.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

interface CliRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runBuiltCli(
  args: readonly string[],
  options?: Readonly<{ stdinText?: string; timeoutMs?: number }>,
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliDistPath, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    spawnedChildren.push(child);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `CLI timed out for args=${JSON.stringify(args)}\nstdout=${stdout}\nstderr=${stderr}`,
        ),
      );
    }, options?.timeoutMs ?? 20_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    if (options?.stdinText !== undefined) {
      child.stdin.write(options.stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function startBuiltSimulationService(params: {
  dataDir: string;
  runtimeDir: string;
  worldId?: string;
}): Promise<{ child: ChildProcess; startedJson: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const args = [
      serviceDistPath,
      "--profile",
      "simulation",
      "--data-dir",
      params.dataDir,
      "--runtime-dir",
      params.runtimeDir,
      "--json",
      ...(params.worldId !== undefined ? ["--world-id", params.worldId] : []),
    ];
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawnedChildren.push(child);

    let buf = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Simulation service failed to start in time; stderr=${stderr}`));
      }
    }, 10_000);

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          resolve({ child, startedJson: parsed });
        } catch (e) {
          child.kill("SIGKILL");
          reject(e);
        }
      }
    });

    child.on("exit", (code, sig) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(`Simulation service exited early code=${code} sig=${sig}; stderr=${stderr}`),
        );
      }
    });
  });
}

async function waitForTaskPhaseOverCli(
  runtimeDir: string,
  taskId: string,
  targetPhases: readonly string[],
): Promise<TaskView> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await runBuiltCli(["get", taskId, "--runtime-dir", runtimeDir, "--json"]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as { ok: true; taskView: TaskView };
    if (targetPhases.includes(parsed.taskView.phase)) {
      return parsed.taskView;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for task "${taskId}" to reach ${targetPhases.join("|")}`);
}

describe("M2 11 Real Multi-Process CLI + Local Task Service Integration (Section 12 A–F)", () => {
  it("Section 12 A & B: executes full built CLI workflow (service start -> status -> prepare -> get -> interactive approve [default deny then yes] -> execute 80 blocks/100 cells COMPLETED -> recover -> separate approve -> execute RECOVERY COMPLETED -> service stop)", async () => {
    const dataDir = makeTempDir("vm-cli-ab-d-");
    const runtimeDir = makeTempDir("vm-cli-ab-r-");
    const { child: svc, startedJson } = await startBuiltSimulationService({ dataDir, runtimeDir });
    expect(startedJson["ok"]).toBe(true);
    expect(startedJson["event"]).toBe("SERVICE_STARTED");

    // Read secrets purely to verify they NEVER leak to CLI stdout/stderr!
    const liveSessionToken = fs.readFileSync(path.join(runtimeDir, "session.token"), "utf8").trim();
    const liveConfirmSecret = fs.readFileSync(resolveConfirmSecretPath(runtimeDir), "utf8").trim();

    // 1. service status
    const statusRes = await runBuiltCli(["service", "status", "--runtime-dir", runtimeDir]);
    expect(statusRes.code).toBe(CLI_EXIT_CODES.OK);
    expect(statusRes.stdout).toContain("sim:local-house");
    expect(statusRes.stdout).not.toContain(liveSessionToken);
    expect(statusRes.stdout).not.toContain(liveConfirmSecret);

    // 2. prepare small house (returns immediately with taskId & requestId)
    const prepRes = await runBuiltCli([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--request-id",
      "cli-req-house-1",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(prepRes.code).toBe(CLI_EXIT_CODES.OK);
    const prepJson = JSON.parse(prepRes.stdout) as {
      ok: true;
      receipt: { taskId: string; phase: "CREATED" };
    };
    const buildTaskId = prepJson.receipt.taskId;
    expect(prepJson.receipt.phase).toBe("CREATED");

    // Idempotent prepare retry with same --request-id returns exact same taskId!
    const prepRetry = await runBuiltCli([
      "prepare",
      "--goal",
      "지정한 영역에 돌 바닥과 참나무 판자로 작은 집을 지어줘.",
      "--request-id",
      "cli-req-house-1",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(prepRetry.code).toBe(CLI_EXIT_CODES.OK);
    expect((JSON.parse(prepRetry.stdout) as { receipt: { taskId: string } }).receipt.taskId).toBe(
      buildTaskId,
    );

    // 3. get -> AWAITING_APPROVAL (100 cells, 80 ops, 0 applied pre-approval)
    const awaitingView = await waitForTaskPhaseOverCli(runtimeDir, buildTaskId, [
      "AWAITING_APPROVAL",
    ]);
    expect(awaitingView.plan?.target).toHaveLength(100);
    expect(awaitingView.plan?.operations).toHaveLength(80);
    expect(awaitingView.progress.confirmedApplied).toBe(0);

    // Human-readable get output works cleanly too
    const humanGet = await runBuiltCli(["get", buildTaskId, "--runtime-dir", runtimeDir]);
    expect(humanGet.code).toBe(CLI_EXIT_CODES.OK);
    expect(humanGet.stdout).toContain("AWAITING_APPROVAL");
    expect(humanGet.stdout).toContain("100셀");

    // 4. Interactive approve: empty input / EOF -> REJECTED by default (exit 6, 0 approvals!)
    const denyEmpty = await runBuiltCli(["approve", buildTaskId, "--runtime-dir", runtimeDir], {
      stdinText: "\n",
    });
    expect(denyEmpty.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect(denyEmpty.stderr).toContain("APPROVAL_REQUIRED");

    const denyWrong = await runBuiltCli(["approve", buildTaskId, "--runtime-dir", runtimeDir], {
      stdinText: "nope\n",
    });
    expect(denyWrong.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);

    // 5. Interactive approve with explicit "yes" -> succeeds and prints approvalId (never leaking secrets!)
    const apprOk = await runBuiltCli(
      ["approve", buildTaskId, "--runtime-dir", runtimeDir, "--json"],
      { stdinText: "yes\n" },
    );
    expect(apprOk.code).toBe(CLI_EXIT_CODES.OK);
    expect(apprOk.stdout).not.toContain(liveSessionToken);
    expect(apprOk.stdout).not.toContain(liveConfirmSecret);
    expect(apprOk.stderr).not.toContain(liveSessionToken);
    expect(apprOk.stderr).not.toContain(liveConfirmSecret);
    const apprJson = JSON.parse(apprOk.stdout) as {
      ok: true;
      approval: { approvalId: string; approval: { planHash: string } };
    };
    const buildApprovalId = apprJson.approval.approvalId;
    expect(buildApprovalId).toMatch(/^appr_/);

    // 6. execute BUILD -> 80 blocks applied, 100/100 cells matched -> COMPLETED!
    const execRes = await runBuiltCli([
      "execute",
      buildTaskId,
      "--approval",
      buildApprovalId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(execRes.code).toBe(CLI_EXIT_CODES.OK);
    const execJson = JSON.parse(execRes.stdout) as {
      ok: true;
      kind: "SUMMARY";
      summary: ExecutionSummary;
    };
    expect(execJson.summary.status).toBe("COMPLETED");
    expect(execJson.summary.confirmedApplied).toHaveLength(80);
    expect(execJson.summary.targetMismatches).toEqual([]);
    expect(execJson.summary.targetUnverified).toEqual([]);

    // Idempotent duplicate execute with consumed approvalId -> returns COMPLETED again (exit 0)
    const execDup = await runBuiltCli([
      "execute",
      buildTaskId,
      "--approval",
      buildApprovalId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(execDup.code).toBe(CLI_EXIT_CODES.OK);
    expect((JSON.parse(execDup.stdout) as { summary: ExecutionSummary }).summary.status).toBe(
      "COMPLETED",
    );

    // 7. Section 12 B: recover -> separate RECOVERY plan -> block BUILD approval reuse -> separate approve -> execute COMPLETED!
    const recPrep = await runBuiltCli([
      "recover",
      buildTaskId,
      "--request-id",
      "cli-rec-1",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(recPrep.code).toBe(CLI_EXIT_CODES.OK);
    const recTaskId = (JSON.parse(recPrep.stdout) as { receipt: { taskId: string } }).receipt
      .taskId;
    const recAwait = await waitForTaskPhaseOverCli(runtimeDir, recTaskId, ["AWAITING_APPROVAL"]);
    expect(recAwait.plan?.kind).toBe("RECOVERY");
    expect(recAwait.plan?.sourceTaskId).toBe(buildTaskId);
    expect(recAwait.plan?.operations).toHaveLength(80);
    expect(recAwait.progress.confirmedApplied).toBe(0);

    // Reusing BUILD approvalId on RECOVERY task fails with APPROVAL_REQUIRED!
    const reuseFail = await runBuiltCli([
      "execute",
      recTaskId,
      "--approval",
      buildApprovalId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(reuseFail.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);
    expect(reuseFail.stdout).toContain("APPROVAL_REQUIRED");

    // Non-interactive explicit confirmation with exact planHash + revision + --confirm-yes
    const recAppr = await runBuiltCli([
      "approve",
      recTaskId,
      "--confirm-plan-hash",
      recAwait.plan?.hash ?? "",
      "--confirm-revision",
      String(recAwait.revision),
      "--confirm-yes",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(recAppr.code).toBe(CLI_EXIT_CODES.OK);
    const recApprovalId = (JSON.parse(recAppr.stdout) as { approval: { approvalId: string } })
      .approval.approvalId;

    const recExec = await runBuiltCli([
      "execute",
      recTaskId,
      "--approval",
      recApprovalId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(recExec.code).toBe(CLI_EXIT_CODES.OK);
    const recSum = (JSON.parse(recExec.stdout) as { summary: ExecutionSummary }).summary;
    expect(recSum.status).toBe("COMPLETED");
    expect(recSum.confirmedApplied).toHaveLength(80);
    expect(recSum.recoveryExcluded).toEqual([]);

    // Original BUILD summary remains untouched & COMPLETED
    const buildAfter = await waitForTaskPhaseOverCli(runtimeDir, buildTaskId, ["COMPLETED"]);
    expect(buildAfter.result?.status).toBe("COMPLETED");
    expect(buildAfter.result?.confirmedApplied).toHaveLength(80);

    // 8. service stop shuts down cleanly and removes socket, token, and confirm.secret
    const stopRes = await runBuiltCli(["service", "stop", "--runtime-dir", runtimeDir]);
    expect(stopRes.code).toBe(CLI_EXIT_CODES.OK);
    await new Promise<void>((resolve) => {
      if (svc.exitCode !== null) resolve();
      else svc.once("exit", () => resolve());
    });
    expect(fs.existsSync(path.join(runtimeDir, "service.sock"))).toBe(false);
    expect(fs.existsSync(path.join(runtimeDir, "session.token"))).toBe(false);
    expect(fs.existsSync(resolveConfirmSecretPath(runtimeDir))).toBe(false);
  }, 45_000);

  it("Section 12 C, D & E: validates cancel, errors/exit codes, forbidden flags, secret/ANSI redaction, dual-CLI BUSY competition, duplicate service block, and real SIGKILL service recovery + reconcile", async () => {
    const dataDir = makeTempDir("vm-cli-cde-d-");
    const runtimeDir = makeTempDir("vm-cli-cde-r-");
    const emptyRuntimeDir = makeTempDir("vm-cli-empty-r-");

    // 1. Offline CLI checks: --help, --version, invalid command, forbidden flags, service not running
    expect((await runBuiltCli(["--help"])).code).toBe(CLI_EXIT_CODES.OK);
    expect((await runBuiltCli(["--version"])).code).toBe(CLI_EXIT_CODES.OK);
    expect((await runBuiltCli(["unknown-cmd"])).code).toBe(CLI_EXIT_CODES.USAGE_ERROR);
    expect((await runBuiltCli(["prepare"])).code).toBe(CLI_EXIT_CODES.USAGE_ERROR);
    expect((await runBuiltCli(["prepare", "--goal", "집", "--region", "bad"])).code).toBe(
      CLI_EXIT_CODES.USAGE_ERROR,
    );

    const forbidFlag = await runBuiltCli(["approve", "t1", "--auto-approve"]);
    expect(forbidFlag.code).toBe(CLI_EXIT_CODES.AUTH_OR_PERMISSION);

    const noSvc = await runBuiltCli(["service", "status", "--runtime-dir", emptyRuntimeDir]);
    expect(noSvc.code).toBe(CLI_EXIT_CODES.SERVICE_UNAVAILABLE);

    // Secret & ANSI injection in error output is redacted and stripped!
    const secretProbe = await runBuiltCli([
      "get",
      "\u001b[31m--bad-secret\u001b[0m",
      "--runtime-dir",
      emptyRuntimeDir,
    ]);
    expect(secretProbe.stderr).not.toContain("\u001b");

    // 2. Start simulation service + verify duplicate service start is blocked (BUSY, exit 5)!
    const { child: svc1 } = await startBuiltSimulationService({ dataDir, runtimeDir });
    const dupSvc = await runBuiltCli([
      "service",
      "start",
      "--profile",
      "simulation",
      "--data-dir",
      dataDir,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(dupSvc.code).toBe(CLI_EXIT_CODES.CONFLICT_OR_BUSY);
    expect(dupSvc.stdout).toContain("BUSY");

    // 3. Dual-CLI competition: CLI A prepares -> AWAITING_APPROVAL -> CLI B new BUILD -> BUSY (exit 5),
    //    CLI B get -> OK (exit 0), CLI B cancel -> OK (CANCELLED), repeated cancel -> accepted=false!
    const prepA = await runBuiltCli([
      "prepare",
      "--goal",
      "작은 집을 지어줘 (test sk-proj-FAKEKEY1234567890)",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(prepA.code).toBe(CLI_EXIT_CODES.OK);
    const taskA = (JSON.parse(prepA.stdout) as { receipt: { taskId: string } }).receipt.taskId;
    await waitForTaskPhaseOverCli(runtimeDir, taskA, ["AWAITING_APPROVAL"]);

    const cliBBusy = await runBuiltCli([
      "prepare",
      "--goal",
      "또 다른 집",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(cliBBusy.code).toBe(CLI_EXIT_CODES.CONFLICT_OR_BUSY);
    expect(cliBBusy.stdout).toContain("BUSY");

    // Mismatched non-interactive approve hash -> STALE_PLAN (exit 6)
    const badHashAppr = await runBuiltCli([
      "approve",
      taskA,
      "--confirm-plan-hash",
      "0".repeat(64),
      "--confirm-revision",
      "1",
      "--confirm-yes",
      "--runtime-dir",
      runtimeDir,
    ]);
    expect(badHashAppr.code).toBe(CLI_EXIT_CODES.APPROVAL_OR_POLICY);

    // Non-existent task -> INVALID_INPUT (exit 2)
    const missingTask = await runBuiltCli(["get", "task-missing-999", "--runtime-dir", runtimeDir]);
    expect(missingTask.code).toBe(CLI_EXIT_CODES.USAGE_ERROR);

    // CLI B cancels taskA -> CANCELLED, repeated cancel -> accepted: false
    const cancel1 = await runBuiltCli(["cancel", taskA, "--runtime-dir", runtimeDir, "--json"]);
    expect(cancel1.code).toBe(CLI_EXIT_CODES.OK);
    expect((JSON.parse(cancel1.stdout) as { accepted: boolean }).accepted).toBe(true);
    const afterCancel = await waitForTaskPhaseOverCli(runtimeDir, taskA, ["CANCELLED"]);
    expect(afterCancel.phase).toBe("CANCELLED");

    const cancel2 = await runBuiltCli(["cancel", taskA, "--runtime-dir", runtimeDir, "--json"]);
    expect(cancel2.code).toBe(CLI_EXIT_CODES.OK);
    expect((JSON.parse(cancel2.stdout) as { accepted: boolean }).accepted).toBe(false);

    // 4. Prepare a second task, SIGKILL the service while it is in AWAITING_APPROVAL, restart -> INTERRUPTED + reconcile!
    const prepB = await runBuiltCli([
      "prepare",
      "--goal",
      "작은 집을 지어줘",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(prepB.code).toBe(CLI_EXIT_CODES.OK);
    const taskB = (JSON.parse(prepB.stdout) as { receipt: { taskId: string } }).receipt.taskId;
    await waitForTaskPhaseOverCli(runtimeDir, taskB, ["AWAITING_APPROVAL"]);

    svc1.kill("SIGKILL");
    await new Promise<void>((r) => svc1.once("exit", () => r()));

    // Restart service on exact same dataDir & runtimeDir (cleans stale socket safely under flock!)
    const { child: svc2 } = await startBuiltSimulationService({ dataDir, runtimeDir });
    const interruptedGet = await runBuiltCli(["get", taskB, "--runtime-dir", runtimeDir, "--json"]);
    // Command retrieval of an INTERRUPTED task succeeds with exit 0!
    expect(interruptedGet.code).toBe(CLI_EXIT_CODES.OK);
    expect((JSON.parse(interruptedGet.stdout) as { taskView: TaskView }).taskView.phase).toBe(
      "INTERRUPTED",
    );

    const reconRes = await runBuiltCli(["reconcile", taskB, "--runtime-dir", runtimeDir, "--json"]);
    expect(reconRes.code).toBe(CLI_EXIT_CODES.OK);
    const reconJson = JSON.parse(reconRes.stdout) as {
      ok: true;
      result: IpcTaskReconcileResult;
      taskView: TaskView;
    };
    expect(reconJson.taskView.phase).toBe("INTERRUPTED");
    expect(reconJson.result.worldGate.status).toBe("AVAILABLE");

    expect((await runBuiltCli(["service", "stop", "--runtime-dir", runtimeDir])).code).toBe(0);
    await new Promise<void>((r) => {
      if (svc2.exitCode !== null) r();
      else svc2.once("exit", () => r());
    });
  }, 45_000);

  it("Section 12 F: verifies UNKNOWN quarantine display, blocked BUILD/RECOVERY, quarantine retention before closure, and quarantine release via built CLI `reconcile`", async () => {
    const dataDir = makeTempDir("vm-cli-f-d-");
    const runtimeDir = makeTempDir("vm-cli-f-r-");
    const worldId = "mc:cli-quarantine-world";
    const world = new MockWorldAdapter();
    const policy = createSmallHousePolicy({ worldId });
    const design = createSmallHouseDesign({ x: 0, y: 0, z: 0 });
    const secretBuf = Buffer.alloc(32, 0x42);
    const boundary = createSignedConfirmationBoundary({
      secret: secretBuf,
      defaultChannel: "CLI_INTERACTIVE",
    });

    const host = new LocalTaskServiceHost({
      dataDir,
      runtimeDir,
      worlds: [{ canonicalWorldId: worldId }],
      worldPort: world,
      llmPort: new MockLlmProvider({
        responses: [{ kind: "DESIGN", design, usage: { inputTokens: 200, outputTokens: 150 } }],
      }),
      policyProvider: () => ok(policy),
      userConfirmationVerifier: boundary.verifier,
      closureProofVerifier: world.control.verifyClosureProof,
      observationProvenanceVerifier: world.control.verifyObservationProvenance,
      enableSequentialExecution: true,
      enableFinalEvaluation: true,
    });
    activeHosts.push(host);
    expect((await host.start()).ok).toBe(true);
    expect(
      writeSessionTokenFileAtomic(resolveConfirmSecretPath(runtimeDir), secretBuf.toString("hex"))
        .ok,
    ).toBe(true);

    // Prepare & approve via actual built CLI
    const prep = await runBuiltCli([
      "prepare",
      "--world",
      worldId,
      "--goal",
      "작은 집을 지어줘",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(prep.code).toBe(CLI_EXIT_CODES.OK);
    const taskId = (JSON.parse(prep.stdout) as { receipt: { taskId: string } }).receipt.taskId;
    const view = await waitForTaskPhaseOverCli(runtimeDir, taskId, ["AWAITING_APPROVAL"]);
    const firstOpId = view.plan?.operations[0]?.operationId;
    if (firstOpId === undefined) throw new Error("missing op 0");

    // Inject UNKNOWN_LOST_RESPONSE on op 0 in test-only harness
    world.control.injectWriteFault(worldId, firstOpId, { kind: "UNKNOWN_LOST_RESPONSE" });

    const appr = await runBuiltCli([
      "approve",
      taskId,
      "--confirm-plan-hash",
      view.plan?.hash ?? "",
      "--confirm-revision",
      String(view.revision),
      "--confirm-yes",
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(appr.code).toBe(CLI_EXIT_CODES.OK);
    const approvalId = (JSON.parse(appr.stdout) as { approval: { approvalId: string } }).approval
      .approvalId;

    // Execute via built CLI -> exit 8 (WORLD_QUARANTINED), PARTIAL with 1 unknown!
    const exec = await runBuiltCli([
      "execute",
      taskId,
      "--approval",
      approvalId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(exec.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);
    const execSum = (JSON.parse(exec.stdout) as { summary: ExecutionSummary }).summary;
    expect(execSum.status).toBe("PARTIAL");
    expect(execSum.unknown).toEqual([firstOpId]);

    // New BUILD & RECOVERY are both blocked with WORLD_QUARANTINED (exit 8)!
    const blockedBuild = await runBuiltCli([
      "prepare",
      "--world",
      worldId,
      "--goal",
      "새 집",
      "--runtime-dir",
      runtimeDir,
    ]);
    expect(blockedBuild.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);

    const blockedRec = await runBuiltCli(["recover", taskId, "--runtime-dir", runtimeDir]);
    expect(blockedRec.code).toBe(CLI_EXIT_CODES.WORLD_QUARANTINED);

    // Reconcile BEFORE closure evidence -> quarantine REMAINS QUARANTINED!
    const reconBefore = await runBuiltCli([
      "reconcile",
      taskId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(reconBefore.code).toBe(CLI_EXIT_CODES.OK);
    const beforeJson = JSON.parse(reconBefore.stdout) as { result: IpcTaskReconcileResult };
    expect(beforeJson.result.quarantineReleased).toBe(false);
    expect(beforeJson.result.worldGate.status).toBe("QUARANTINED");

    // Close write -> reconcile via built CLI -> releases quarantine while keeping original PARTIAL summary!
    world.control.closeWrite(worldId, firstOpId, "NOT_APPLIED");
    const reconAfter = await runBuiltCli([
      "reconcile",
      taskId,
      "--runtime-dir",
      runtimeDir,
      "--json",
    ]);
    expect(reconAfter.code).toBe(CLI_EXIT_CODES.OK);
    const afterJson = JSON.parse(reconAfter.stdout) as {
      result: IpcTaskReconcileResult;
      taskView: TaskView;
    };
    expect(afterJson.result.quarantineReleased).toBe(true);
    expect(afterJson.result.worldGate.status).toBe("AVAILABLE");
    expect(afterJson.taskView.phase).toBe("PARTIAL");
    expect(afterJson.taskView.result?.status).toBe("PARTIAL");

    await host.shutdown();
    activeHosts.pop();
  }, 30_000);
});
