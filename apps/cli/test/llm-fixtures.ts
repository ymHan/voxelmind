import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, expect, vi } from "vitest";
import { registeredModel, type OpenAISimulation } from "@voxelmind/llm-provider";
import type { Result, TaskView } from "@voxelmind/shared";
import {
  runCli,
  createSimulationServiceHost,
  type SimulationServiceBundle,
  type CliIo,
} from "../src/index.js";
import { openServiceModel } from "../src/llm/profile.js";

export function value<T>(res: Result<T>) {
  if (!res.ok) throw new Error(res.error.message);
  return res.value;
}

export function envelope() {
  const text = JSON.stringify({
    status: "OK",
    summary: "돌 표식",
    reason: "",
    primitives: [{ op: "set_cell", position: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" }],
  });
  return {
    object: "response",
    model: registeredModel.model,
    status: "completed",
    error: null,
    incomplete_details: null,
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: {
      input_tokens: 500,
      output_tokens: 80,
      total_tokens: 580,
      input_tokens_details: {
        cached_tokens: 0,
        cache_write_tokens: 0,
        cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
      },
      output_tokens_details: { reasoning_tokens: 10 },
    },
  };
}

export function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "vm09-"));
  const directory = join(root, "voxelmind");
  fs.mkdirSync(directory, { mode: 0o700 });
  const runtimeDir = join(root, "rt");
  const dataDir = join(root, "data");
  const env = {
    XDG_CONFIG_HOME: root,
    VOXELMIND_RUNTIME_DIR: runtimeDir,
    VOXELMIND_DATA_DIR: dataDir,
  };
  const config = join(directory, "provider.json"),
    consent = join(directory, "consent.json");
  const ledger = join(directory, "budget", "budget-ledger.json");
  const key = "sk-" + "synthetic".repeat(4);
  const { provider, model } = registeredModel;
  fs.writeFileSync(config, JSON.stringify({ provider, model }), { mode: 0o600 });
  fs.writeFileSync(join(directory, "openai.key"), key, { mode: 0o600 });
  const hosts: SimulationServiceBundle[] = [];
  onTestFinished(async () => {
    for (const { host } of hosts) await host.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function capture(overrides: Partial<CliIo> = {}) {
    const out: string[] = [],
      errors: string[] = [];
    const io: CliIo = {
      env,
      stdout: (s) => out.push(s),
      stderr: (s) => errors.push(s),
      isInteractiveStdin: false,
      promptLine: async () => null,
      ...overrides,
    };
    return { io, out, errors };
  }
  async function run(args: string[], overrides: Partial<CliIo> = {}, json = true) {
    const { io, out, errors } = capture(overrides);
    const code = await runCli(json ? [...args, "--json"] : args, io);
    const all = [...out, ...errors].join("\n");
    expect(all.includes(key)).toBe(false);
    return { code, all, body: json ? JSON.parse(out.at(-1) ?? "{}") : undefined };
  }
  const grant = () =>
    run(["llm", "consent", "grant"], { isInteractiveStdin: true, promptLine: async () => "동의" });
  const revoke = () => run(["llm", "consent", "revoke"]);
  const prepare = () =>
    run([
      "prepare",
      "--goal",
      "돌 표식 한 칸을 놓아 줘",
      "--region",
      "0,0,0:0,0,0",
      "--llm-profile",
      "openai",
    ]);
  const status = async () => (await run(["service", "status"])).body.status.llmProvider;
  async function wait(taskId: string, phases: string[]): Promise<TaskView> {
    return vi.waitFor(
      async () => {
        const view: TaskView = (await run(["get", taskId])).body.taskView;
        expect(phases).toContain(view.phase);
        return view;
      },
      { interval: 10 },
    );
  }
  async function start(respond: OpenAISimulation["respond"] = async () => ({ json: envelope() })) {
    const send = vi.fn(respond);
    const bundle = value(
      createSimulationServiceHost({
        runtimeDir,
        dataDir,
        openModel: () => openServiceModel(directory, {}, send, () => Date.UTC(2026, 11, 23, 12)),
      }),
    );
    hosts.push(bundle);
    value(await bundle.host.start());
    return { ...bundle, send };
  }
  return {
    root,
    env,
    directory,
    config,
    consent,
    ledger,
    key,
    runtimeDir,
    dataDir,
    run,
    capture,
    prepare,
    grant,
    revoke,
    start,
    wait,
    status,
  };
}
