import { computeSnapshotHash, type Cell, type Vec3 } from "@voxelmind/shared";
import { encodeSnapshotToModelWorldState } from "@voxelmind/design-engine";
import { air, stone, wood, v, zero, box, wire, scope, value } from "./wire-fixtures.js";
export const cases = [
  {
    id: "EVAL-N01",
    size: [5, 4, 5],
    floor: 25,
    timber: 55,
    empty: 20,
    changes: 80,
    door: [v(2, 1, 0), v(2, 2, 0)],
  },
  {
    id: "EVAL-N02",
    size: [7, 5, 7],
    floor: 49,
    timber: 119,
    empty: 77,
    changes: 168,
    door: [v(3, 1, 0), v(3, 2, 0)],
  },
  {
    id: "EVAL-N03",
    size: [6, 4, 4],
    floor: 76,
    timber: 0,
    empty: 20,
    changes: 76,
    door: [v(5, 1, 1), v(5, 2, 2)],
  },
] as const;
export function sample(example: (typeof cases)[number], origin: Vec3, existing: string = air) {
  const {
    size: [dx, dy, dz],
    door,
    id,
  } = example;
  const absolute = (x: number, y: number, z: number) => v(x + origin.x, y + origin.y, z + origin.z);
  const { policy } = scope(absolute(dx - 1, dy - 1, dz - 1), origin);
  const { region, worldId } = policy;
  const cells: Cell[] = [];
  for (let y = 0; y < dy; y++)
    for (let x = 0; x < dx; x++)
      for (let z = 0; z < dz; z++) {
        cells.push({ position: absolute(x, y, z), block: y === 0 ? existing : air });
      }
  const snapshot = {
    region,
    worldId,
    cells,
    observedAt: "2026-12-23T00:00:00Z",
    hash: computeSnapshotHash({ region, worldId, cells }),
  };
  const wall = id === "EVAL-N03" ? stone : wood;
  const raw = wire(
    box("fill_box", zero, v(dx - 1, 0, dz - 1)),
    box("walls_box", v(0, 1, 0), v(dx - 1, dy - 2, dz - 1), wall),
    box("fill_box", v(1, 1, 1), v(dx - 2, dy - 2, dz - 2), air),
    box("fill_box", door[0], door[1], air),
    box("fill_box", v(0, dy - 1, 0), v(dx - 1, dy - 1, dz - 1), wall),
  );
  const state = value(encodeSnapshotToModelWorldState(snapshot));
  return { snapshot, policy, raw, state };
}
