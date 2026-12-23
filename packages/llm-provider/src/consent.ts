import { createHash } from "node:crypto";
import { errFrom, ok, type Result } from "@voxelmind/shared";
import { parseRecord, readPrivateFile } from "./private-file.js";
import { registeredModel } from "./registry.js";

export const transmissionScope = Object.freeze([
  "goal",
  "regionSize",
  "relativeCompressedBlocks",
  "allowedBlocks",
  "outputJsonSchema",
]);
export const transmissionScopeHash = createHash("sha256")
  .update(JSON.stringify(transmissionScope))
  .digest("hex");

export function checkConsent(directory: string): Result<void> {
  const file = readPrivateFile(directory, "consent.json");
  if (!file.ok) return file;
  const record = parseRecord(file.value, [
    "provider",
    "model",
    "transmissionScopeHash",
    "acceptedAt",
  ]);
  const time = record?.acceptedAt;
  if (
    record?.provider !== registeredModel.provider ||
    record.model !== registeredModel.model ||
    record.transmissionScopeHash !== transmissionScopeHash ||
    !time ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(time) ||
    !Number.isFinite(Date.parse(time)) ||
    Date.parse(time) > Date.now() ||
    new Date(time).toISOString() !== (time.includes(".") ? time : time.slice(0, -1) + ".000Z")
  ) {
    return errFrom("FORBIDDEN", "현재 공급자, 모델과 전송 항목에 대한 동의가 필요합니다.");
  }
  return ok(undefined);
}
