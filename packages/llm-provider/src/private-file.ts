import fs from "node:fs";
import path from "node:path";
import { errFrom, ok, type Result } from "@voxelmind/shared";

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const maxBytes = 16384;
const denied = () => errFrom("FORBIDDEN", "서비스 전용 파일의 보안 조건을 확인할 수 없습니다.");

export function checkMount(fd: number) {
  const id = /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  const line = fs
    .readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .find((row) => row.startsWith(id + " "));
  const type = line?.split(" - ")[1]?.split(" ")[0];
  return !!type && !/^(?:9p|v9fs|(?:fuse\.)?drvfs2?)$/i.test(type);
}

// 경로 각 요소를 열린 상위 디렉터리에 상대적으로 열어 링크 교체를 차단한다.
export function openDirectory(directory: string) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory || directory === "/")
    throw new Error();
  let fd = fs.openSync("/", O_RDONLY | O_DIRECTORY);
  try {
    for (const part of directory.slice(1).split("/")) {
      const parent = fd;
      fd = fs.openSync(`/proc/self/fd/${parent}/${part}`, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      fs.closeSync(parent);
    }
    return fd;
  } catch {
    fs.closeSync(fd);
    throw new Error();
  }
}

export function sameDirectory(directory: string, dir: number) {
  const current = openDirectory(directory);
  try {
    const a = fs.fstatSync(dir, { bigint: true }),
      b = fs.fstatSync(current, { bigint: true });
    return (
      a.dev === b.dev &&
      a.ino === b.ino &&
      process.geteuid?.() === Number(a.uid) &&
      (a.mode & 0o7777n) === 0o700n &&
      checkMount(current)
    );
  } finally {
    fs.closeSync(current);
  }
}

export function readPrivateFile(
  directory: string,
  name: "provider.json" | "openai.key" | "consent.json",
): Result<string | undefined> {
  try {
    const dir = openDirectory(directory);
    try {
      const before = fs.fstatSync(dir, { bigint: true });
      if (!process.geteuid) return denied();
      const uid = BigInt(process.geteuid());
      if (before.uid !== uid || (before.mode & 0o7777n) !== 0o700n || !checkMount(dir))
        return denied();
      const file = `/proc/self/fd/${dir}/${name}`;
      let fd: number;
      try {
        fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      } catch (error) {
        if (
          name !== "provider.json" &&
          sameDirectory(directory, dir) &&
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          fs.fstatSync(dir, { bigint: true }).ctimeNs === before.ctimeNs
        )
          return ok(undefined);
        return denied();
      }
      try {
        const info = fs.fstatSync(fd, { bigint: true });
        if (
          !info.isFile() ||
          info.uid !== uid ||
          info.nlink !== 1n ||
          (info.mode & 0o7777n) !== 0o600n ||
          info.size > maxBytes ||
          !checkMount(fd)
        )
          return denied();
        const data = Buffer.alloc(Number(info.size) + 1);
        const n = fs.readSync(fd, data);
        const after = fs.lstatSync(file, { bigint: true });
        if (
          !sameDirectory(directory, dir) ||
          n !== Number(info.size) ||
          after.dev !== info.dev ||
          after.ino !== info.ino ||
          after.ctimeNs !== info.ctimeNs ||
          fs.fstatSync(dir, { bigint: true }).ctimeNs !== before.ctimeNs
        )
          return denied();
        return ok(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, n)),
        );
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      fs.closeSync(dir);
    }
  } catch {
    return denied();
  }
}

// 두 파일 모두 문자열 필드만 갖는 평면 JSON이다. 중복 키도 거절한다.
export function parseRecord(
  raw: string | undefined,
  keys: readonly string[],
): Record<string, string> | undefined {
  if (!raw) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length !== keys.length ||
      raw.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length !== keys.length
    )
      return;
    if (keys.every((k) => Object.hasOwn(record, k) && typeof record[k] === "string"))
      return record as Record<string, string>;
  } catch {
    return;
  }
  return undefined;
}
