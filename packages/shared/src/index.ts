export type Vec3 = Readonly<{ x: number; y: number; z: number }>;

export function isVec3(value: unknown): value is Vec3 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const entries = Object.entries(value);
  return (
    entries.length === 3 &&
    entries.every(
      ([axis, coordinate]) =>
        (axis === "x" || axis === "y" || axis === "z") && Number.isInteger(coordinate),
    )
  );
}
