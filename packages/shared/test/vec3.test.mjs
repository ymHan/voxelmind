import { isVec3 } from "@voxelmind/shared";
import { expect, it } from "vitest";

it("accepts three integer coordinates in any field order", () => {
  expect(isVec3({ z: 3, x: -1, y: 0 })).toBe(true);
});

it.each(
  [
    { x: 1, y: 2 },
    { x: 1, y: 2, distance: 3 },
    { x: 1, y: 2, z: 3, extra: true },
    { x: "1", y: 2, z: 3 },
    { x: 1.5, y: 2, z: 3 },
    { x: Infinity, y: 2, z: 3 },
    { x: NaN, y: 2, z: 3 },
    null,
    [1, 2, 3],
  ].map((value) => ({ value })),
)("rejects invalid coordinates: $value", ({ value }) => {
  expect(isVec3(value)).toBe(false);
});
