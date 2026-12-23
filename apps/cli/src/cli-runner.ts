import { randomUUID } from "node:crypto";
import readline from "node:readline";
import { buildVerifiedPlanPreview } from "@voxelmind/agent-core";
import {
  errFrom,
  isSha256Hex,
  ok,
  validateRegion,
  type DomainError,
  type Region,
  type Result,
} from "@voxelmind/shared";
import { LocalServiceIpcClient } from "./client/client.js";
import {
  CLI_EXIT_CODES,
  exitCodeFromErrorCode,
  exitCodeFromExecutionSummary,
  sanitizeCliError,
  sanitizeTerminalText,
  type CliExitCode,
} from "./formatters/exit-codes.js";
import {
  formatApprovalPreview,
  formatCancelOutput,
  formatDomainErrorOutput,
  formatExecutionSummary,
  formatPrepareReceipt,
  formatReconcileOutput,
  formatServiceStatus,
  formatTaskView,
} from "./formatters/text.js";
import { createMinecraftServiceHost } from "./minecraft/profile.js";
import { resolveRuntimeDir } from "./service/runtime-paths.js";
import {
  DEFAULT_SIMULATION_REGION,
  DEFAULT_SIMULATION_WORLD_ID,
  createSimulationServiceHost,
  readLocalConfirmationBoundary,
  resolveDefaultDataDir,
} from "./simulation/profile.js";

export const CLI_VERSION = "0.1.0" as const;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  promptLine(prompt: string, useStderr?: boolean): Promise<string | null>;
  readonly isInteractiveStdin: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function createNodeCliIo(): CliIo {
  return {
    stdout(text: string): void {
      process.stdout.write(`${text}\n`);
    },
    stderr(text: string): void {
      process.stderr.write(`${text}\n`);
    },
    promptLine(prompt: string, useStderr = false): Promise<string | null> {
      return new Promise((resolve) => {
        const rl = readline.createInterface({
          input: process.stdin,
          output: useStderr ? process.stderr : process.stdout,
          terminal: Boolean(process.stdin.isTTY),
        });
        let answered = false;
        rl.question(prompt, (answer) => {
          answered = true;
          rl.close();
          resolve(answer);
        });
        rl.on("close", () => {
          if (!answered) {
            resolve(null);
          }
        });
      });
    },
    isInteractiveStdin: Boolean(process.stdin.isTTY),
    env: process.env,
  };
}

const FORBIDDEN_PRIVILEGED_FLAGS = new Set([
  "--principal-id",
  "--principal",
  "--auto-approve",
  "--skip-approval",
  "--bypass-approval",
  "--force-release",
  "--ownership-evidence",
  "--max-changes",
  "--allowed-blocks",
  "--policy-version",
  "--api-key",
  "--openai-api-key",
  "--llm-api-key",
  "--bridge-token",
  "--bridge-secret",
  "--write-approval-token",
]);

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "--profile",
  "--config",
  "--data-dir",
  "--runtime-dir",
  "--world-id",
  "--world",
  "--goal",
  "--region",
  "--request-id",
  "--approval",
  "--approval-id",
  "--confirm-plan-hash",
  "--confirm-revision",
  "--timeout-ms",
]);

const BOOLEAN_FLAGS = new Set([
  "--help",
  "-h",
  "--version",
  "-V",
  "--json",
  "--confirm-yes",
  "--no-release-quarantine",
]);

function parseCliArgs(argv: readonly string[]): Result<ParsedArgs> {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (token === "--") {
      for (let j = i + 1; j < argv.length; j += 1) {
        const rest = argv[j];
        if (rest !== undefined) positionals.push(rest);
      }
      break;
    }

    if (token.startsWith("-")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (FORBIDDEN_PRIVILEGED_FLAGS.has(flagName)) {
        return errFrom(
          "FORBIDDEN",
          `Option "${flagName}" is forbidden: principal, approval, ownership, and policy controls cannot be overridden by CLI flags`,
        );
      }

      if (BOOLEAN_FLAGS.has(flagName)) {
        if (inlineVal !== undefined) {
          return errFrom("INVALID_INPUT", `Boolean flag "${flagName}" does not take a value`);
        }
        flags.set(flagName, true);
        continue;
      }

      if (VALUE_FLAGS.has(flagName)) {
        let val = inlineVal;
        if (val === undefined) {
          const next = argv[i + 1];
          if (next === undefined) {
            return errFrom("INVALID_INPUT", `Option "${flagName}" requires a value`);
          }
          val = next;
          i += 1;
        }
        flags.set(flagName, val);
        continue;
      }

      return errFrom("INVALID_INPUT", `Unknown CLI option "${flagName}"`);
    }

    positionals.push(token);
  }

  return ok({ positionals, flags });
}

function getStringFlag(
  flags: ReadonlyMap<string, string | true>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const v = flags.get(name);
    if (typeof v === "string") {
      return v;
    }
  }
  return undefined;
}

function getBoolFlag(flags: ReadonlyMap<string, string | true>, ...names: string[]): boolean {
  return names.some((n) => flags.get(n) === true);
}

/**
 * Parses a region string in format `x1,y1,z1:x2,y2,z2` (supports negative integers).
 */
export function parseRegionSpec(raw: string): Result<Region> {
  const parts = raw.trim().split(":");
  if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
    return errFrom(
      "INVALID_INPUT",
      `Invalid --region format "${sanitizeTerminalText(raw)}": expected "x1,y1,z1:x2,y2,z2" (e.g. "0,0,0:4,3,4")`,
    );
  }
  const parseVec = (seg: string): Result<{ x: number; y: number; z: number }> => {
    const nums = seg.split(",").map((s) => s.trim());
    if (nums.length !== 3) {
      return errFrom("INVALID_INPUT", `Invalid coordinate triple "${sanitizeTerminalText(seg)}"`);
    }
    const parsed = nums.map((n) => (/^-?\d+$/.test(n) ? Number(n) : Number.NaN));
    const [x, y, z] = parsed;
    if (
      x === undefined ||
      y === undefined ||
      z === undefined ||
      !Number.isSafeInteger(x) ||
      !Number.isSafeInteger(y) ||
      !Number.isSafeInteger(z)
    ) {
      return errFrom(
        "INVALID_INPUT",
        `Coordinates must be safe integers in "${sanitizeTerminalText(seg)}"`,
      );
    }
    return ok({ x, y, z });
  };

  const minRes = parseVec(parts[0]);
  if (!minRes.ok) return minRes;
  const maxRes = parseVec(parts[1]);
  if (!maxRes.ok) return maxRes;

  return validateRegion({ min: minRes.value, max: maxRes.value }, "region");
}

function resolveClientRuntimeDir(
  flags: ReadonlyMap<string, string | true>,
  env: Readonly<Record<string, string | undefined>>,
): Result<string> {
  const explicit = getStringFlag(flags, "--runtime-dir");
  if (explicit !== undefined && explicit.trim().length > 0) {
    return ok(explicit.trim());
  }
  return resolveRuntimeDir(env);
}

function getMainHelpText(): string {
  return [
    `VoxelMind CLI v${CLI_VERSION} (로컬 시뮬레이션 및 실제 Minecraft Paper 프로파일 — 설계 모델: 모의 모델)`,
    "",
    "사용법:",
    "  voxelmind <명령> [옵션]",
    "",
    "서비스 명령:",
    "  service start [--profile simulation] [--data-dir <경로>] [--runtime-dir <경로>] [--world-id <ID>]",
    "  service start --profile minecraft --config <설정파일> [--data-dir <경로>] [--runtime-dir <경로>]",
    "  service status [--runtime-dir <경로>] [--json]",
    "  service stop [--runtime-dir <경로>] [--json]",
    "",
    "작업 명령:",
    "  prepare   --goal <목표> [--world <ID>] [--region <x1,y1,z1:x2,y2,z2>] [--request-id <ID>] [--json]",
    "  get       <taskId> [--json]",
    "  approve   <taskId> [--confirm-plan-hash <SHA256> --confirm-revision <N> --confirm-yes] [--json]",
    "  execute   <taskId> --approval <approvalId> [--json]",
    "  cancel    <taskId> [--json]",
    "  recover   <sourceTaskId> [--request-id <ID>] [--json]",
    "  reconcile <taskId> [--no-release-quarantine] [--json]",
    "",
    "공통 옵션:",
    "  --runtime-dir <경로>  로컬 서비스 UDS 소켓/토큰 디렉터리",
    "  --json                자동화 가능한 순수 JSON 출력",
    "  -h, --help            도움말 표시",
    "  -V, --version         버전 표시",
  ].join("\n");
}

function getCommandHelpText(command: string): string {
  switch (command) {
    case "service":
      return [
        "사용법: voxelmind service <start|status|stop> [옵션]",
        "  start   포그라운드 로컬 작업 서비스 시작",
        "          --profile simulation [--data-dir <경로>] [--runtime-dir <경로>] [--world-id <ID>]",
        "          --profile minecraft --config <0600 설정파일> [--data-dir <경로>] [--runtime-dir <경로>]",
        "  status  실행 중인 로컬 서비스·프로파일·Minecraft 브리지 및 세계 상태 조회",
        "  stop    실행 중인 로컬 서비스 정상 종료",
      ].join("\n");
    case "prepare":
      return [
        "사용법: voxelmind prepare --goal <목표> [옵션]",
        `  --goal <목표>            건축 요청 설명 (필수)`,
        `  --world <worldId>        대상 세계 (기본: ${DEFAULT_SIMULATION_WORLD_ID})`,
        `  --region <x1,y1,z1:x2,y2,z2>  요청 영역 (기본: 0,0,0:4,3,4)`,
        "  --request-id <id>        등록 멱등성 키 (미지정 시 자동 생성)",
        "  --runtime-dir <경로>     서비스 런타임 디렉터리",
        "  --json                   JSON 출력",
      ].join("\n");
    case "get":
      return "사용법: voxelmind get <taskId> [--runtime-dir <경로>] [--json]";
    case "approve":
      return [
        "사용법: voxelmind approve <taskId> [옵션]",
        "  저장된 계획 미리보기를 출력하고 명시적 사용자 확인 후 승인을 발급합니다(기본 거부).",
        "  비대화형 확인 시 --confirm-plan-hash <64자 해시> --confirm-revision <리비전> --confirm-yes 모두 필요.",
      ].join("\n");
    case "execute":
      return "사용법: voxelmind execute <taskId> --approval <approvalId> [--runtime-dir <경로>] [--json]";
    case "cancel":
      return "사용법: voxelmind cancel <taskId> [--runtime-dir <경로>] [--json]";
    case "recover":
      return "사용법: voxelmind recover <sourceTaskId> [--request-id <id>] [--runtime-dir <경로>] [--json]";
    case "reconcile":
      return "사용법: voxelmind reconcile <taskId> [--no-release-quarantine] [--runtime-dir <경로>] [--json]";
    default:
      return getMainHelpText();
  }
}

function emitError(io: CliIo, error: DomainError, jsonMode: boolean): CliExitCode {
  const safe = sanitizeCliError(error);
  const code = exitCodeFromErrorCode(safe.code);
  if (jsonMode) {
    io.stdout(JSON.stringify({ ok: false, error: safe }));
  } else {
    io.stderr(formatDomainErrorOutput(safe));
  }
  return code;
}

async function withConnectedClient<T>(
  runtimeDir: string,
  timeoutMs: number,
  fn: (client: LocalServiceIpcClient) => Promise<Result<T>>,
): Promise<Result<T>> {
  const conn = await LocalServiceIpcClient.connect({
    runtimeDir,
    requestTimeoutMs: timeoutMs,
  });
  if (!conn.ok) {
    return conn;
  }
  const client = conn.value;
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = createNodeCliIo(),
): Promise<CliExitCode> {
  const parsedRes = parseCliArgs(argv);
  const jsonHint = argv.includes("--json");
  if (!parsedRes.ok) {
    return emitError(io, parsedRes.error, jsonHint);
  }

  const { positionals, flags } = parsedRes.value;
  const jsonMode = getBoolFlag(flags, "--json");
  const helpFlag = getBoolFlag(flags, "--help", "-h");
  const versionFlag = getBoolFlag(flags, "--version", "-V");

  if (versionFlag) {
    if (jsonMode) {
      io.stdout(JSON.stringify({ ok: true, version: CLI_VERSION }));
    } else {
      io.stdout(`voxelmind ${CLI_VERSION}`);
    }
    return CLI_EXIT_CODES.OK;
  }

  const command = positionals[0];
  if (command === undefined || command === "help") {
    const target = command === "help" ? positionals[1] : undefined;
    io.stdout(target !== undefined ? getCommandHelpText(target) : getMainHelpText());
    return CLI_EXIT_CODES.OK;
  }
  if (helpFlag) {
    io.stdout(getCommandHelpText(command));
    return CLI_EXIT_CODES.OK;
  }

  const timeoutFlag = getStringFlag(flags, "--timeout-ms");
  let requestTimeoutMs = 130_000;
  if (timeoutFlag !== undefined) {
    const parsedTimeout = Number(timeoutFlag);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 500 || parsedTimeout > 300_000) {
      return emitError(
        io,
        errFrom("INVALID_INPUT", "--timeout-ms must be an integer between 500 and 300000").error,
        jsonMode,
      );
    }
    requestTimeoutMs = parsedTimeout;
  }

  const rtRes = resolveClientRuntimeDir(flags, io.env);
  if (!rtRes.ok) {
    return emitError(io, rtRes.error, jsonMode);
  }
  const runtimeDir = rtRes.value;

  // ---------------------------------------------------------------------------
  // service <start|status|stop>
  // ---------------------------------------------------------------------------
  if (command === "service") {
    const sub = positionals[1];
    if (sub === undefined) {
      return emitError(
        io,
        errFrom(
          "INVALID_INPUT",
          'Missing service subcommand: expected "start", "status", or "stop"',
        ).error,
        jsonMode,
      );
    }

    if (sub === "start") {
      const profile = getStringFlag(flags, "--profile") ?? "simulation";
      const configPath = getStringFlag(flags, "--config");
      const explicitDataDir = getStringFlag(flags, "--data-dir");
      const explicitRuntimeDir = getStringFlag(flags, "--runtime-dir");

      if (profile !== "simulation" && profile !== "minecraft") {
        return emitError(
          io,
          errFrom(
            "UNSUPPORTED",
            `Unsupported profile "${sanitizeTerminalText(profile)}": expected "simulation" or "minecraft"`,
          ).error,
          jsonMode,
        );
      }

      let resolveStopped!: () => void;
      const stoppedPromise = new Promise<void>((resolve) => {
        resolveStopped = resolve;
      });

      if (profile === "minecraft") {
        if (configPath === undefined || configPath.trim().length === 0) {
          return emitError(
            io,
            errFrom(
              "INVALID_INPUT",
              'Option "--config <CONFIG_PATH>" (mode 0600) is required for "--profile minecraft"',
            ).error,
            jsonMode,
          );
        }
        if (getStringFlag(flags, "--world-id", "--world") !== undefined) {
          return emitError(
            io,
            errFrom(
              "INVALID_INPUT",
              'Option "--world-id" cannot be combined with "--profile minecraft"; set expectedCanonicalWorldId in the 0600 config file',
            ).error,
            jsonMode,
          );
        }

        const bundleRes = createMinecraftServiceHost({
          configPath: configPath.trim(),
          ...(explicitDataDir !== undefined ? { dataDir: explicitDataDir } : {}),
          ...(explicitRuntimeDir !== undefined
            ? { runtimeDir: explicitRuntimeDir }
            : io.env["VOXELMIND_RUNTIME_DIR"] !== undefined
              ? { runtimeDir }
              : {}),
          installSignalHandlers: false,
          onStopRequested: () => resolveStopped(),
        });
        if (!bundleRes.ok) {
          return emitError(io, bundleRes.error, jsonMode);
        }
        const bundle = bundleRes.value;

        const startRes = await bundle.host.start();
        if (!startRes.ok) {
          return emitError(io, startRes.error, jsonMode);
        }

        const hs = bundle.adapter.getHandshakeInfo();
        const readiness = bundle.adapter.getBridgeReadiness();

        if (jsonMode) {
          io.stdout(
            JSON.stringify({
              ok: true,
              event: "SERVICE_STARTED",
              profile: "minecraft",
              llmMode: "simulation",
              worldId: bundle.worldId,
              dataDir: bundle.dataDir,
              runtimeDir: bundle.runtimeDir,
              socketPath: startRes.value.runtimePaths.socketPath,
              principalId: startRes.value.principalId,
              minecraftBridge: {
                connected: bundle.adapter.getConnectionState() === "CONNECTED",
                mode: hs?.mode ?? "bridge-v1",
                serverInstanceId: hs?.serverInstanceId,
                worldName: hs?.worldName,
                dimensionKey: hs?.dimensionKey,
                exclusiveEditingStatus: hs?.exclusiveEditingStatus ?? "UNKNOWN",
                ledgersHealthy: hs?.ledgersHealthy ?? false,
                productWriteReady: readiness.productWriteReady,
              },
            }),
          );
        } else {
          io.stdout(
            [
              "[VoxelMind 로컬 작업 서비스 시작 완료]",
              "프로파일: minecraft (실제 Minecraft Paper 브리지 연동 · 설계 모델: 모의 모델)",
              `대상 세계 (canonicalWorldId): ${bundle.worldId}`,
              `브리지 모드: ${hs?.mode ?? "bridge-v1"} | 단독 편집: ${hs?.exclusiveEditingStatus ?? "UNKNOWN"} | 제품 쓰기 준비: ${readiness.productWriteReady ? "예 (개별 작업 승인 필수)" : "아니오 (읽기 전용 또는 차단됨)"}`,
              `데이터 디렉터리: ${bundle.dataDir}`,
              `런타임 디렉터리: ${bundle.runtimeDir}`,
              `인증 주체: ${startRes.value.principalId}`,
              "다른 터미널에서 `voxelmind service status`, `voxelmind prepare ...`, `voxelmind service stop`을 실행하세요.",
              "종료하려면 Ctrl-C 또는 `voxelmind service stop`을 실행하세요.",
            ].join("\n"),
          );
        }

        const onSignal = (): void => {
          void bundle.host.shutdown().finally(() => resolveStopped());
        };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        try {
          await stoppedPromise;
        } finally {
          process.removeListener("SIGINT", onSignal);
          process.removeListener("SIGTERM", onSignal);
          await bundle.host.shutdown();
        }
        return CLI_EXIT_CODES.OK;
      }

      if (configPath !== undefined) {
        return emitError(
          io,
          errFrom("INVALID_INPUT", 'Option "--config" is only valid with "--profile minecraft"')
            .error,
          jsonMode,
        );
      }

      const dataDir = resolveDefaultDataDir(explicitDataDir, io.env);
      const worldId = getStringFlag(flags, "--world-id", "--world") ?? DEFAULT_SIMULATION_WORLD_ID;

      const bundleRes = createSimulationServiceHost({
        dataDir,
        runtimeDir,
        worldId,
        installSignalHandlers: false,
        onStopRequested: () => resolveStopped(),
      });
      if (!bundleRes.ok) {
        return emitError(io, bundleRes.error, jsonMode);
      }
      const bundle = bundleRes.value;

      const startRes = await bundle.host.start();
      if (!startRes.ok) {
        return emitError(io, startRes.error, jsonMode);
      }

      if (jsonMode) {
        io.stdout(
          JSON.stringify({
            ok: true,
            event: "SERVICE_STARTED",
            profile: "simulation",
            llmMode: "simulation",
            worldId: bundle.worldId,
            dataDir: bundle.dataDir,
            runtimeDir: bundle.runtimeDir,
            socketPath: startRes.value.runtimePaths.socketPath,
            principalId: startRes.value.principalId,
          }),
        );
      } else {
        io.stdout(
          [
            "[VoxelMind 로컬 작업 서비스 시작 완료]",
            "프로파일: simulation (경량 로컬 시뮬레이션 — 실제 Minecraft 서버 및 외부 LLM 미연동)",
            `대상 세계: ${bundle.worldId}`,
            `데이터 디렉터리: ${bundle.dataDir}`,
            `런타임 디렉터리: ${bundle.runtimeDir}`,
            `인증 주체: ${startRes.value.principalId}`,
            "다른 터미널에서 `voxelmind service status`, `voxelmind prepare ...`, `voxelmind service stop`을 실행하세요.",
            "종료하려면 Ctrl-C 또는 `voxelmind service stop`을 실행하세요.",
          ].join("\n"),
        );
      }

      const onSignal = (): void => {
        void bundle.host.shutdown().finally(() => resolveStopped());
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        await stoppedPromise;
      } finally {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        await bundle.host.shutdown();
      }
      return CLI_EXIT_CODES.OK;
    }

    if (sub === "status") {
      const res = await withConnectedClient(runtimeDir, requestTimeoutMs, (c) =>
        c.getServiceStatus(),
      );
      if (!res.ok) {
        return emitError(io, res.error, jsonMode);
      }
      if (jsonMode) {
        io.stdout(JSON.stringify({ ok: true, status: res.value }));
      } else {
        io.stdout(formatServiceStatus(res.value));
      }
      return CLI_EXIT_CODES.OK;
    }

    if (sub === "stop") {
      const res = await withConnectedClient(runtimeDir, requestTimeoutMs, (c) => c.stopService());
      if (!res.ok) {
        return emitError(io, res.error, jsonMode);
      }
      if (jsonMode) {
        io.stdout(JSON.stringify({ ok: true, stopping: true }));
      } else {
        io.stdout("[VoxelMind 로컬 작업 서비스 정상 종료 요청 완료]");
      }
      return CLI_EXIT_CODES.OK;
    }

    return emitError(
      io,
      errFrom("INVALID_INPUT", `Unknown service subcommand "${sanitizeTerminalText(sub)}"`).error,
      jsonMode,
    );
  }

  // ---------------------------------------------------------------------------
  // prepare
  // ---------------------------------------------------------------------------
  if (command === "prepare") {
    const goal = getStringFlag(flags, "--goal");
    if (goal === undefined || goal.trim().length === 0) {
      return emitError(
        io,
        errFrom("INVALID_INPUT", 'Missing required option "--goal <건축 목표>"').error,
        jsonMode,
      );
    }
    const explicitWorldId = getStringFlag(flags, "--world", "--world-id");
    const regionSpec = getStringFlag(flags, "--region");
    let region: Region = DEFAULT_SIMULATION_REGION;
    if (regionSpec !== undefined) {
      const regRes = parseRegionSpec(regionSpec);
      if (!regRes.ok) {
        return emitError(io, regRes.error, jsonMode);
      }
      region = regRes.value;
    }
    const requestId = getStringFlag(flags, "--request-id") ?? `req-build-${randomUUID()}`;

    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, async (c) => {
      let resolvedWorldId = explicitWorldId ?? DEFAULT_SIMULATION_WORLD_ID;
      let isMinecraftProfile = resolvedWorldId.startsWith("mc-paper:");
      if (explicitWorldId === undefined) {
        const statusRes = await c.getServiceStatus();
        if (
          statusRes.ok &&
          statusRes.value.profile === "minecraft" &&
          statusRes.value.worlds.length === 1 &&
          statusRes.value.worlds[0] !== undefined
        ) {
          resolvedWorldId = statusRes.value.worlds[0].canonicalWorldId;
          isMinecraftProfile = true;
        }
      }
      const prepRes = await c.prepare(
        { goal: goal.trim(), worldId: resolvedWorldId, region },
        requestId,
      );
      if (!prepRes.ok) {
        return prepRes;
      }
      return ok({ receipt: prepRes.value, worldId: resolvedWorldId, isMinecraftProfile });
    });
    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }
    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          receipt: res.value.receipt,
          requestId,
          worldId: res.value.worldId,
          region,
          ...(res.value.isMinecraftProfile ? { profile: "minecraft", llmMode: "simulation" } : {}),
        }),
      );
    } else {
      io.stdout(
        formatPrepareReceipt({
          receipt: res.value.receipt,
          kind: "BUILD",
          requestId,
          worldId: res.value.worldId,
          region,
          goal: goal.trim(),
          simulationNotice:
            !res.value.isMinecraftProfile && res.value.worldId === DEFAULT_SIMULATION_WORLD_ID,
          minecraftNotice: res.value.isMinecraftProfile,
        }),
      );
    }
    return CLI_EXIT_CODES.OK;
  }

  // ---------------------------------------------------------------------------
  // get
  // ---------------------------------------------------------------------------
  if (command === "get") {
    const taskId = positionals[1];
    if (taskId === undefined || taskId.trim().length === 0) {
      return emitError(io, errFrom("INVALID_INPUT", "Missing required <taskId>").error, jsonMode);
    }
    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, (c) =>
      c.getTask(taskId.trim()),
    );
    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }
    if (jsonMode) {
      io.stdout(JSON.stringify({ ok: true, taskView: res.value }));
    } else {
      io.stdout(formatTaskView(res.value));
    }
    return CLI_EXIT_CODES.OK;
  }

  // ---------------------------------------------------------------------------
  // approve
  // ---------------------------------------------------------------------------
  if (command === "approve") {
    const taskId = positionals[1];
    if (taskId === undefined || taskId.trim().length === 0) {
      return emitError(io, errFrom("INVALID_INPUT", "Missing required <taskId>").error, jsonMode);
    }

    const confirmHashArg = getStringFlag(flags, "--confirm-plan-hash");
    const confirmRevArg = getStringFlag(flags, "--confirm-revision");
    const confirmYesFlag = getBoolFlag(flags, "--confirm-yes");

    if (confirmHashArg !== undefined && !isSha256Hex(confirmHashArg)) {
      return emitError(
        io,
        errFrom("INVALID_INPUT", "--confirm-plan-hash must be a 64-character lowercase SHA-256 hex")
          .error,
        jsonMode,
      );
    }

    let confirmRevNum: number | undefined;
    if (confirmRevArg !== undefined) {
      confirmRevNum = Number(confirmRevArg);
      if (!Number.isSafeInteger(confirmRevNum) || confirmRevNum <= 0) {
        return emitError(
          io,
          errFrom("INVALID_INPUT", "--confirm-revision must be a positive integer").error,
          jsonMode,
        );
      }
    }

    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, async (client) => {
      const viewRes = await client.getTask(taskId.trim());
      if (!viewRes.ok) {
        return viewRes;
      }
      const view = viewRes.value;
      const previewRes = buildVerifiedPlanPreview(view);
      if (!previewRes.ok) {
        return previewRes;
      }
      const preview = previewRes.value;

      // Always present the verified preview before confirmation (in --json mode, send preview to stderr so stdout stays pure JSON)
      const previewText = formatApprovalPreview(preview, view);
      if (jsonMode) {
        io.stderr(previewText);
      } else {
        io.stdout(previewText);
      }

      // Check explicit non-interactive confirmation flags vs interactive prompt
      const hasNonInteractiveTriple =
        confirmHashArg !== undefined && confirmRevNum !== undefined && confirmYesFlag;

      if (hasNonInteractiveTriple) {
        if (confirmHashArg !== preview.planHash) {
          return errFrom(
            "STALE_PLAN",
            "Provided --confirm-plan-hash does not match the current stored planHash; approval rejected",
          );
        }
        if (confirmRevNum !== preview.revision) {
          return errFrom(
            "REVISION_CONFLICT",
            `Provided --confirm-revision (${confirmRevNum}) does not match current revision (${preview.revision}); approval rejected`,
          );
        }
      } else if (confirmHashArg !== undefined || confirmRevNum !== undefined || confirmYesFlag) {
        return errFrom(
          "APPROVAL_REQUIRED",
          "Non-interactive approval requires ALL THREE: --confirm-plan-hash <sha256> --confirm-revision <n> --confirm-yes",
        );
      } else {
        // Explicit interactive user confirmation (default: REJECT!)
        const shortHash = preview.planHash.slice(0, 8);
        const answer = await io.promptLine(
          `위 계획을 승인하시겠습니까? 승인하려면 'yes' 또는 '${shortHash}' 입력 [기본: 거부]: `,
          jsonMode,
        );
        const trimmed = answer === null ? "" : answer.trim();
        if (trimmed !== "yes" && trimmed !== shortHash) {
          return errFrom(
            "APPROVAL_REQUIRED",
            "User did not explicitly confirm the plan preview (approval rejected by default)",
          );
        }
      }

      const boundaryRes = readLocalConfirmationBoundary(runtimeDir);
      if (!boundaryRes.ok) {
        return boundaryRes;
      }

      const principalId = client.getPrincipalId();
      if (principalId === undefined) {
        return errFrom("FORBIDDEN", "Authenticated principalId is unavailable on IPC session");
      }

      const proof = boundaryRes.value.confirmPreview({
        principalId,
        preview,
        confirmedAt: new Date().toISOString(),
        channel: "CLI_INTERACTIVE",
      });

      return client.approveTask({
        taskId: preview.taskId,
        planHash: preview.planHash,
        expectedRevision: preview.revision,
        confirmation: proof,
      });
    });

    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }

    if (jsonMode) {
      io.stdout(JSON.stringify({ ok: true, approval: res.value }));
    } else {
      io.stdout(
        [
          "[승인 발급 완료]",
          `작업 ID: ${res.value.approval.taskId}`,
          `승인 ID (approvalId): ${res.value.approvalId}`,
          `결합된 계획 해시: ${res.value.approval.planHash}`,
          `만료 시각 (UTC): ${res.value.approval.expiresAt}`,
          `다음 명령: voxelmind execute ${res.value.approval.taskId} --approval ${res.value.approvalId}`,
        ].join("\n"),
      );
    }
    return CLI_EXIT_CODES.OK;
  }

  // ---------------------------------------------------------------------------
  // execute
  // ---------------------------------------------------------------------------
  if (command === "execute") {
    const taskId = positionals[1];
    if (taskId === undefined || taskId.trim().length === 0) {
      return emitError(io, errFrom("INVALID_INPUT", "Missing required <taskId>").error, jsonMode);
    }
    const approvalId = getStringFlag(flags, "--approval", "--approval-id");
    if (approvalId === undefined || approvalId.trim().length === 0) {
      return emitError(
        io,
        errFrom("APPROVAL_REQUIRED", 'Missing required option "--approval <approvalId>"').error,
        jsonMode,
      );
    }

    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, (c) =>
      c.executeTask(taskId.trim(), approvalId.trim()),
    );
    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }

    const val = res.value;
    if ("phase" in val) {
      if (jsonMode) {
        io.stdout(JSON.stringify({ ok: true, kind: "TASK_VIEW", taskView: val }));
      } else {
        io.stdout(formatTaskView(val));
      }
      if (val.result !== undefined) {
        return exitCodeFromExecutionSummary(val.result);
      }
      return CLI_EXIT_CODES.OK;
    }

    if (jsonMode) {
      io.stdout(JSON.stringify({ ok: true, kind: "SUMMARY", summary: val }));
    } else {
      io.stdout(formatExecutionSummary(val));
    }
    return exitCodeFromExecutionSummary(val);
  }

  // ---------------------------------------------------------------------------
  // cancel
  // ---------------------------------------------------------------------------
  if (command === "cancel") {
    const taskId = positionals[1];
    if (taskId === undefined || taskId.trim().length === 0) {
      return emitError(io, errFrom("INVALID_INPUT", "Missing required <taskId>").error, jsonMode);
    }

    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, async (c) => {
      const cancelRes = await c.cancelTask(taskId.trim());
      if (!cancelRes.ok) {
        return cancelRes;
      }
      const viewRes = await c.getTask(taskId.trim());
      return ok({
        accepted: cancelRes.value.accepted,
        ...(viewRes.ok ? { taskView: viewRes.value } : {}),
      });
    });
    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }
    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          taskId: taskId.trim(),
          accepted: res.value.accepted,
          ...(res.value.taskView !== undefined ? { taskView: res.value.taskView } : {}),
        }),
      );
    } else {
      io.stdout(formatCancelOutput(taskId.trim(), res.value.accepted, res.value.taskView));
    }
    return CLI_EXIT_CODES.OK;
  }

  // ---------------------------------------------------------------------------
  // recover
  // ---------------------------------------------------------------------------
  if (command === "recover") {
    const sourceTaskId = positionals[1];
    if (sourceTaskId === undefined || sourceTaskId.trim().length === 0) {
      return emitError(
        io,
        errFrom("INVALID_INPUT", "Missing required <sourceTaskId>").error,
        jsonMode,
      );
    }
    const requestId = getStringFlag(flags, "--request-id") ?? `req-recover-${randomUUID()}`;

    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, (c) =>
      c.prepareRecovery(sourceTaskId.trim(), requestId),
    );
    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }
    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          receipt: res.value,
          sourceTaskId: sourceTaskId.trim(),
          requestId,
        }),
      );
    } else {
      io.stdout(
        formatPrepareReceipt({
          receipt: res.value,
          kind: "RECOVERY",
          requestId,
          sourceTaskId: sourceTaskId.trim(),
        }),
      );
    }
    return CLI_EXIT_CODES.OK;
  }

  // ---------------------------------------------------------------------------
  // reconcile
  // ---------------------------------------------------------------------------
  if (command === "reconcile") {
    const taskId = positionals[1];
    if (taskId === undefined || taskId.trim().length === 0) {
      return emitError(io, errFrom("INVALID_INPUT", "Missing required <taskId>").error, jsonMode);
    }
    const noRelease = getBoolFlag(flags, "--no-release-quarantine");

    const res = await withConnectedClient(runtimeDir, requestTimeoutMs, async (c) => {
      const recRes = await c.reconcileTask(taskId.trim(), { releaseQuarantine: !noRelease });
      if (!recRes.ok) {
        return recRes;
      }
      const viewRes = await c.getTask(taskId.trim());
      return ok({
        reconcile: recRes.value,
        ...(viewRes.ok ? { taskView: viewRes.value } : {}),
      });
    });
    if (!res.ok) {
      return emitError(io, res.error, jsonMode);
    }

    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          result: res.value.reconcile,
          ...(res.value.taskView !== undefined ? { taskView: res.value.taskView } : {}),
        }),
      );
    } else {
      io.stdout(formatReconcileOutput(res.value.reconcile, res.value.taskView));
    }
    return CLI_EXIT_CODES.OK;
  }

  return emitError(
    io,
    errFrom(
      "INVALID_INPUT",
      `Unknown command "${sanitizeTerminalText(command)}". Run "voxelmind --help" for usage.`,
    ).error,
    jsonMode,
  );
}
