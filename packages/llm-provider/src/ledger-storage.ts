import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { checkMount, openDirectory } from "./private-file.js";

export function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
const maximum = 32 * 1024 * 1024;
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_WRONLY, O_EXCL, O_CREAT } = fs.constants;

function verify(fd: number, directory: boolean) {
  const st = fs.fstatSync(fd);
  if (
    !process.geteuid ||
    st.uid !== process.geteuid() ||
    !checkMount(fd) ||
    (directory
      ? !st.isDirectory() || (st.mode & 0o7777) !== 0o700
      : !st.isFile() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 || st.size > maximum)
  )
    throw new Error();
}

// 최초 생성은 새 디렉터리에만 허용한다. 기존 디렉터리에서 파일이 사라지면 복구가 필요하다.
function acquire(directory: string, create: boolean) {
  if (!path.isAbsolute(directory) || directory !== path.resolve(directory) || directory === "/")
    throw new Error();
  const parent = path.dirname(directory);
  const root = parent === "/" ? fs.openSync("/", O_RDONLY | O_DIRECTORY) : openDirectory(parent);
  try {
    const target = `/proc/self/fd/${root}/${path.basename(directory)}`;
    if (create) {
      if (!checkMount(root)) throw new Error();
      fs.mkdirSync(target, { mode: 0o700 });
      fs.fsyncSync(root);
    }
    return fs.openSync(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } finally {
    fs.closeSync(root);
  }
}

export function openStorage(
  directory: string,
  create: boolean,
  fileName: "budget-ledger.json" | "offline-evaluation.json" = "budget-ledger.json",
) {
  const dir = acquire(directory, create);
  const base = `/proc/self/fd/${dir}`;
  const file = base + "/" + fileName;
  let identity: bigint | undefined;
  let closed = false;
  function close() {
    if (!closed) {
      closed = true;
      fs.closeSync(dir);
    }
  }
  try {
    verify(dir, true);
    // flock 잠금은 상속한 파일 디스크립터가 가리키는 열린 파일에 결합된다. 교체되는 원장 대신 디렉터리를 서비스 수명 동안 잠근다.
    if (
      spawnSync("/usr/bin/flock", ["-n", "3"], {
        stdio: ["ignore", "ignore", "ignore", dir],
        env: {},
      }).status !== 0
    )
      throw new Error();
    fs.fsyncSync(dir);
  } catch {
    close();
    throw new Error();
  }
  function check() {
    if (closed) throw new Error();
    verify(dir, true);
    const current = openDirectory(directory);
    try {
      const a = fs.fstatSync(dir, { bigint: true }),
        b = fs.fstatSync(current, { bigint: true });
      if (a.dev !== b.dev || a.ino !== b.ino) throw new Error();
    } finally {
      fs.closeSync(current);
    }
  }
  function read() {
    check();
    const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      verify(fd, false);
      const inode = fs.fstatSync(fd, { bigint: true }).ino;
      if (identity !== undefined && identity !== inode) throw new Error();
      identity = inode;
      const data = fs.readFileSync(fd);
      if (data.length > maximum) throw new Error();
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    } finally {
      fs.closeSync(fd);
    }
  }
  function save(raw: string, previous: string | undefined) {
    check();
    if (Buffer.byteLength(raw) > maximum) throw new Error();
    const temp = base + "/.budget-" + randomUUID();
    let nextInode: bigint;
    const fd = fs.openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      verify(fd, false);
      fs.writeFileSync(fd, raw);
      fs.fdatasyncSync(fd);
      const st = fs.fstatSync(fd, { bigint: true }),
        current = fs.lstatSync(temp, { bigint: true });
      if (st.ino !== current.ino || st.dev !== current.dev) throw new Error();
      nextInode = st.ino;
    } finally {
      fs.closeSync(fd);
    }
    if (
      previous === undefined
        ? fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined
        : read() !== previous
    )
      throw new Error();
    if (fs.lstatSync(temp, { bigint: true }).ino !== nextInode) throw new Error();
    fs.renameSync(temp, file);
    identity = nextInode;
    fs.fsyncSync(dir);
    if (read() !== raw) throw new Error();
  }
  return { close, read, save };
}
