import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import { checkSelection } from "./config.js";
import { checkConsent, transmissionScopeHash } from "./consent.js";
import { checkMount, openDirectory, readPrivateFile, sameDirectory } from "./private-file.js";
import { registeredModel } from "./registry.js";

const denied = () =>
  errFrom("FORBIDDEN", "동의 파일 또는 설정이 변경되었거나 안전하게 처리할 수 없습니다.");
function withDirectory<T>(
  directory: string,
  action: (base: string, dir: number) => Result<T>,
): Result<T> {
  try {
    const dir = openDirectory(directory);
    try {
      if (
        !sameDirectory(directory, dir) ||
        spawnSync("/usr/bin/flock", ["-n", "3"], {
          stdio: ["ignore", "ignore", "ignore", dir],
          env: {},
        }).status !== 0
      )
        return denied();
      return action("/proc/self/fd/" + dir, dir);
    } finally {
      fs.closeSync(dir);
    }
  } catch {
    return denied();
  }
}

function identity(file: string | number) {
  const stat =
    typeof file === "number"
      ? fs.fstatSync(file, { bigint: true })
      : fs.lstatSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.ctimeNs].join("/");
}

// 프롬프트를 기다리는 동안 잠금을 점유하지 않는다. 확인 뒤에도 같은 디렉터리와 설정에서만 발행한다.
export function beginConsent(directory: string): Result<() => Result<void>> {
  return withDirectory(directory, (base, fd) => {
    const before = identity(fd) + ":" + identity(base + "/provider.json");
    const selection = checkSelection(directory);
    if (!selection.ok) return selection;
    if (fs.lstatSync(base + "/consent.json", { throwIfNoEntry: false }))
      return errFrom("FORBIDDEN", "기존 동의를 먼저 확인하고 llm consent revoke로 철회하세요.");
    return ok(() =>
      withDirectory(directory, (current, dir) => {
        if (
          before !== identity(dir) + ":" + identity(current + "/provider.json") ||
          !checkSelection(directory).ok
        )
          return denied();
        const providerFile = identity(current + "/provider.json");
        const { provider, model } = registeredModel;
        const content = JSON.stringify({
          provider,
          model,
          transmissionScopeHash,
          acceptedAt: new Date().toISOString(),
        });
        const tmp = current + "/.consent-" + randomUUID();
        const fd = fs.openSync(
          tmp,
          fs.constants.O_WRONLY |
            fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW,
          0o600,
        );
        try {
          fs.writeFileSync(fd, content);
          fs.fdatasyncSync(fd);
          const info = fs.fstatSync(fd, { bigint: true });
          if (
            !info.isFile() ||
            !checkMount(fd) ||
            info.nlink !== 1n ||
            (info.mode & 0o7777n) !== 0o600n ||
            Number(info.uid) !== process.geteuid?.() ||
            identity(tmp) !== [info.dev, info.ino, info.ctimeNs].join("/") ||
            !sameDirectory(directory, dir) ||
            providerFile !== identity(current + "/provider.json")
          )
            return denied();
          // link(2)는 기존 대상이 있으면 원자적으로 실패한다. 임시 이름 제거 전에는 nlink 검사로 읽기를 막는다.
          fs.linkSync(tmp, current + "/consent.json");
        } finally {
          fs.closeSync(fd);
          fs.unlinkSync(tmp);
        }
        fs.fsyncSync(dir);
        return sameDirectory(directory, dir) && checkSelection(directory).ok
          ? checkConsent(directory)
          : denied();
      }),
    );
  });
}

// 모델이 만료되었거나 설정이 잘못된 경우에도 기존 동의를 철회할 수 있어야 한다.
export function revokeConsent(directory: string): Result<void> {
  return withDirectory(directory, (base, dir) => {
    const target = base + "/consent.json";
    const before = fs.lstatSync(target, { throwIfNoEntry: false }) && identity(target);
    const existing = readPrivateFile(directory, "consent.json");
    if (!existing.ok || !sameDirectory(directory, dir)) return denied();
    if (existing.value !== undefined) {
      if (before !== identity(target)) return denied();
      fs.unlinkSync(target);
      fs.fsyncSync(dir);
    }
    return sameDirectory(directory, dir) && !fs.lstatSync(target, { throwIfNoEntry: false })
      ? ok(undefined)
      : denied();
  });
}
