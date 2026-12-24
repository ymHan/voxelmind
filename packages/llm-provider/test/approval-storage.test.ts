import fs from "node:fs";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { openApprovalAuthority } from "../src/providers/openai/authority.js";
import { digest } from "../src/ledger-storage.js";
import { authorityFixture, witness } from "./authority-fixtures.js";
import { value } from "./wire-fixtures.js";
import { envelope } from "./openai-fixtures.js";

afterEach(() => vi.restoreAllMocks());
it("개인 소유·권한과 단일 작성자 잠금을 강제한다", async () => {
  const f = authorityFixture();
  for (const [path, mode] of [
    [f.dir, 0o700],
    [f.file, 0o600],
  ] as const) {
    const stats = fs.statSync(path);
    expect(stats.mode & 0o7777).toBe(mode);
    expect(stats.uid).toBe(process.geteuid?.());
  }
  expect(openApprovalAuthority(f.dir, "resume", f.service).ok).toBe(false);
  const uid = process.geteuid;
  if (!uid) throw new Error();
  vi.spyOn(process, "geteuid").mockReturnValue(uid() + 1);
  expect(f.auth.audit().ok).toBe(false);
});
it.each(["directory", "permissions", "hardlink", "symlink", "replaced", "damaged"] as const)(
  "발행 직전 %s 변경은 신규 발행을 차단한다",
  async (fault) => {
    const f = authorityFixture();
    await f.approve();
    f.verifyDispatch.mockImplementationOnce(async () => {
      switch (fault) {
        case "directory":
          fs.chmodSync(f.dir, 0o755);
          break;
        case "permissions":
          fs.chmodSync(f.file, 0o644);
          break;
        case "hardlink":
          fs.linkSync(f.file, f.file + ".hard");
          break;
        case "symlink":
          fs.renameSync(f.file, f.file + ".old");
          fs.symlinkSync(f.file + ".old", f.file);
          break;
        case "replaced":
          fs.renameSync(f.file, f.file + ".old");
          fs.copyFileSync(f.file + ".old", f.file);
          break;
        case "damaged":
          fs.writeFileSync(f.file, "{");
          break;
      }
      return { ok: true, value: undefined };
    });
    expect((await f.auth.run()).ok).toBe(false);
    expect(f.count).not.toHaveBeenCalled();
    expect(f.respond).not.toHaveBeenCalled();
    expect(f.auth.audit().ok).toBe(false);
  },
);
it("철회 전 원본, 복사본, 변조본과 서비스 기준 누락을 거부한다", async () => {
  const f = authorityFixture(),
    ids = await f.approve();
  const old = fs.readFileSync(f.file, "utf8");
  value(f.auth.revoke(ids.transfer));
  const current = fs.readFileSync(f.file, "utf8");
  f.auth.close();
  expect(openApprovalAuthority(f.dir, "resume", { ...f.service, checkpoint: witness() }).ok).toBe(
    false,
  );
  for (const raw of [old, current.replace(ids.count, ids.execute), current.slice(0, -1)]) {
    fs.writeFileSync(f.file, raw);
    expect(f.resume().ok).toBe(false);
    expect(fs.readFileSync(f.file, "utf8")).toEqual(raw);
  }
});
it("신뢰된 저장 계층에서도 버전, 승인 계약과 비용 연결의 모순은 복원하지 않는다", async () => {
  const f = authorityFixture();
  await f.approve();
  expect((await f.auth.run()).ok).toBe(true);
  f.auth.close();
  const original = fs.readFileSync(f.file, "utf8");
  for (const fault of [
    "version",
    "missing",
    "extra",
    "duplicate",
    "scope",
    "amount",
    "attempt",
    "transaction",
  ]) {
    const data = JSON.parse(original);
    const row = data.records[3];
    switch (fault) {
      case "version":
        data.version = 3;
        break;
      case "missing":
        data.records.pop();
        break;
      case "extra":
        row.approved = true;
        break;
      case "duplicate":
        data.records.push(row);
        break;
      case "scope":
        row.scopeHash = "b".repeat(64);
        break;
      case "amount":
        data.records[2].amount++;
        break;
      case "attempt":
        row.attempt = "a".repeat(64);
        break;
      case "transaction":
        data.budget.data.entries[1].charged++;
        data.budget.checksum = digest(JSON.stringify(data.budget.data));
        break;
    }
    const raw = JSON.stringify(data);
    fs.writeFileSync(f.file, raw);
    const checkpoint = witness();
    checkpoint.advance(undefined, digest(raw));
    expect(openApprovalAuthority(f.dir, "resume", { ...f.service, checkpoint }).ok, fault).toBe(
      false,
    );
  }
});
it("승인 저장 오류와 비용 저장 오류 후 신규 사용을 차단한다", async () => {
  for (const step of ["issue", "reserve"]) {
    const f = authorityFixture();
    if (step === "reserve") await f.approve();
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("synthetic-private");
    });
    const result =
      step === "reserve" ? await f.auth.run() : await f.auth.issue(f.request("transfer"));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("synthetic-private");
    expect(f.resume().ok).toBe(false);
    expect(f.count).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  }
});

// 자식은 독립 테스트 서비스다. 외부 보관자 갱신만 부모에 전달한다.
// 승인과 비용의 단일 교체 경계를 실제 프로세스 강제 종료로 검증한다.
it.each([
  ["before-confirm", 0, 0, "unused"],
  ["before-save", 0, 0, "blocked"],
  ["after-save", 0, 0, "unused"],
  ["before-reserve", 0, 0, "unused"],
  ["count-reserved", 1, 10, "uncertain"],
  ["count-issued", 2, 10, "uncertain"],
  ["count-settled", 3, 7, "consumed"],
  ["generate-reserved", 4, 632, "uncertain"],
  ["generate-issued", 5, 632, "uncertain"],
  ["generate-settled", 6, 95, "completed"],
  ["revoke-before", 0, 0, "blocked"],
  ["revoke-after", 0, 0, "revoked"],
] as const)(
  "프로세스 종료 %s 이후 영속 경계 복원",
  { timeout: 20000 },
  async (phase, stop, charge, use) => {
    const f = authorityFixture();
    const issue = ["before-confirm", "before-save", "after-save"].includes(phase);
    const ids = issue ? undefined : await f.approve();
    f.auth.close();
    const initial = digest(fs.readFileSync(f.file, "utf8"));
    expect(f.service.checkpoint.matches(initial)).toBe(true);
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
 import {openApprovalAuthority} from "./dist/providers/openai/authority.js";
 import {loadProviderConfig} from "@voxelmind/llm-provider";
 import fs from "node:fs";
 const phase=${JSON.stringify(phase)},context=${JSON.stringify(f.context)};
 const crash=()=>process.kill(process.pid,"SIGKILL");
 let head="${initial}";
 const options={
 principal:()=>context.scope.principal,now:()=>${f.time.clock()},current:()=>context,
 signal:new AbortController().signal,
 config:loadProviderConfig(${JSON.stringify(dirname(f.dir))},{VOXELMIND_OPENAI_API_KEY:"sk-"+"synthetic".repeat(4)}).value,
 confirm:async text=>{if(phase==="before-confirm")crash();return text.split("\\n").at(-1)},
 verifyDispatch:async()=>({ok:true,value:undefined}),
 count:async()=>({fee:7,json:{object:"response.input_tokens",input_tokens:500}}),
 respond:async()=>({json:${JSON.stringify(envelope())}}),
 checkpoint:{matches:v=>v===head,advance:(v,next)=>{
 if(v!==head)return false;
 head=next;fs.writeSync(1,next+"\\n");return true;
 }}
 };
 const result=openApprovalAuthority(${JSON.stringify(f.dir)},"resume",options);
 if(!result.ok)process.exit(2);
 const service=result.value;
 let n=0;
 const rename=fs.renameSync;
 fs.renameSync=(a,b)=>{
 if(["before-save","revoke-before"].includes(phase))crash();
 rename(a,b);n++;
 if(n===${stop}||["after-save","revoke-after"].includes(phase))crash();
 };
 if(phase==="before-reserve")crash();
 if(${issue})await service.issue(${JSON.stringify(f.request("transfer"))});
 else if(phase.startsWith("revoke"))service.revoke("${ids?.execute ?? ""}");
 else await service.run();
 process.exit(3);
 `,
      ],
      { env: {}, encoding: "utf8", timeout: 12000 },
    );
    expect(child.signal, "자식 종료 코드 " + child.status).toBe("SIGKILL");
    let prev = initial;
    for (const line of child.stdout.trim().split("\n").filter(Boolean)) {
      expect(line).toMatch(/^[a-f0-9]{64}$/);
      expect(f.service.checkpoint.advance(prev, line)).toBe(true);
      prev = line;
    }
    const resumed = f.resume();
    if (use === "blocked") {
      expect(resumed.ok).toBe(false);
      return;
    }
    const auth = value(resumed);
    const rows = value(auth.audit());
    if (issue) {
      expect(rows).toHaveLength(phase === "after-save" ? 1 : 0);
      return;
    }
    const execute = rows.at(-1);
    if (use === "revoked") expect(execute?.status).toBe("revoked");
    else expect(execute?.use).toBe(use);
    const summary = value(auth.summary());
    expect(summary.settledMicroUsd + summary.uncertainMicroUsd).toBe(charge);
    expect(summary.reservedMicroUsd).toBe(0);
    if (use === "unused") expect((await auth.run()).ok).toBe(true);
    else {
      expect((await auth.run()).ok).toBe(false);
      expect(f.count).not.toHaveBeenCalled();
      expect(f.respond).not.toHaveBeenCalled();
    }
  },
);
