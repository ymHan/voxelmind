import net from "node:net";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import {
  resolveRuntimePaths,
  validateExistingRuntimeDirectory,
  validateExistingSocketFile,
  type RuntimePaths,
} from "../service/runtime-paths.js";
import { readSessionTokenFile } from "../service/session.js";

export type ClientConnectionTarget = Readonly<{
  runtimePaths: RuntimePaths;
  sessionToken: string;
}>;

export type ConnectUdsOptions = Readonly<{
  runtimeDir: string;
  tokenOverride?: string;
  connectTimeoutMs?: number;
}>;

/**
 * Validates runtime directory, socket file, and session token file security boundaries
 * from the client side before dialing the local UDS endpoint.
 * Never accesses journal files or world locks directly.
 */
export function prepareClientConnectionTarget(
  options: ConnectUdsOptions,
): Result<ClientConnectionTarget> {
  const pathsRes = resolveRuntimePaths(options.runtimeDir);
  if (!pathsRes.ok) {
    return pathsRes;
  }
  const runtimePaths = pathsRes.value;

  const dirCheck = validateExistingRuntimeDirectory(runtimePaths.runtimeDir);
  if (!dirCheck.ok) {
    return dirCheck;
  }

  const sockCheck = validateExistingSocketFile(runtimePaths.socketPath);
  if (!sockCheck.ok) {
    return sockCheck;
  }

  let sessionToken: string;
  if (options.tokenOverride !== undefined) {
    sessionToken = options.tokenOverride;
  } else {
    const tokenRes = readSessionTokenFile(runtimePaths.tokenPath);
    if (!tokenRes.ok) {
      return tokenRes;
    }
    sessionToken = tokenRes.value;
  }

  return ok({ runtimePaths, sessionToken });
}

export async function dialLocalUdsSocket(
  socketPath: string,
  connectTimeoutMs = 5_000,
): Promise<Result<net.Socket>> {
  return new Promise<Result<net.Socket>>((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(errFrom("TIMEOUT", "Timed out connecting to local task service UDS socket"));
      }
    }, connectTimeoutMs);

    socket.once("connect", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(ok(socket));
      }
    });

    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(
          errFrom(
            "WORLD_UNAVAILABLE",
            `Failed to connect to local task service: ${error.code ?? "IO_ERROR"}`,
          ),
        );
      }
    });
  });
}
