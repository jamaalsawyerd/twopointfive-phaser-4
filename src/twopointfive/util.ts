/**
 * Small helpers used across the engine: angle conversion and wrapping, and clamp.
 */
const DEG_TO_RAD: number = Math.PI / 180;

function toRad(deg: number): number {
  return deg * DEG_TO_RAD;
}

/** Wraps an angle in radians into [-PI, PI), e.g. to take the shorter way round between two headings. */
function wrapAngle(rad: number): number {
  return rad - 2 * Math.PI * Math.floor((rad + Math.PI) / (2 * Math.PI));
}

function limit(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export { toRad, wrapAngle, limit, DEG_TO_RAD };
