// Small vector and rotation tools for posing: 3x3 rotations (row-major, as core/transformMath.ts) from axes, directions
// and rotation vectors, and the split of a bone's rotation into swing and twist. DOM-free.
import { eulerMatrix, matrixEuler, multiply3, type Mat3 } from '../transformMath';
import type { Vec3 } from '../types';

const RAD = Math.PI / 180;

export const IDENTITY3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export const add = (a: readonly number[], b: readonly number[]): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: readonly number[], b: readonly number[]): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mulS = (a: readonly number[], f: number): Vec3 => [a[0] * f, a[1] * f, a[2] * f];
export const madd = (a: readonly number[], b: readonly number[], f: number): Vec3 => [a[0] + b[0] * f, a[1] + b[1] * f, a[2] + b[2] * f];
export const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: readonly number[], b: readonly number[]): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a: readonly number[]): number => Math.hypot(a[0], a[1], a[2]);
export const distance = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const mix = (a: readonly number[], b: readonly number[], t: number): Vec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** The unit vector along `a`, or `fallback` when it has no length. */
export function unit(a: readonly number[], fallback: Vec3 = [0, 1, 0]): Vec3 {
  const l = length(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : fallback;
}

/** What of `a` is at right angles to the unit vector `axis`. */
export const reject = (a: readonly number[], axis: readonly number[]): Vec3 => madd(a, axis, -dot(a, axis));

/** Some unit vector at right angles to the unit vector `a`; always the same one. */
export function perpendicular(a: readonly number[]): Vec3 {
  const other: Vec3 = Math.abs(a[0]) < 0.6 ? [1, 0, 0] : [0, 0, 1];
  return unit(reject(other, a));
}

export const transpose3 = (m: Mat3): Mat3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
export const mul3 = (a: Mat3, b: Mat3): Mat3 => multiply3(a, b);
export const turn = (m: Mat3, v: readonly number[]): Vec3 => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];
/** The rotation whose columns are the given axes. */
export const fromColumns = (x: readonly number[], y: readonly number[], z: readonly number[]): Mat3 => [x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]];
export const columnOf = (m: Mat3, c: number): Vec3 => [m[c], m[3 + c], m[6 + c]];

/** The turn about the unit vector `axis` by `angle` radians. */
export function axisAngle(axis: readonly number[], angle: number): Mat3 {
  const [x, y, z] = axis;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  // prettier-ignore
  return [
    t * x * x + c,     t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c,     t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ];
}

/** The shortest turn that takes the direction `a` into the direction `b` (unit vectors). */
export function fromTo(a: readonly number[], b: readonly number[]): Mat3 {
  const axis = cross(a, b);
  const s = length(axis);
  const c = dot(a, b);
  if (s < 1e-12) return c > 0 ? IDENTITY3 : axisAngle(perpendicular(a), Math.PI);
  return axisAngle([axis[0] / s, axis[1] / s, axis[2] / s], Math.atan2(s, c));
}

/** The turn as axis times angle in radians (angle 0..pi). */
export function rotationVector(m: Mat3): Vec3 {
  const v: Vec3 = [m[7] - m[5], m[2] - m[6], m[3] - m[1]];
  const s = length(v) / 2;
  const c = (m[0] + m[4] + m[8] - 1) / 2;
  const angle = Math.atan2(s, c);
  if (s > 1e-7) return mulS(v, angle / (2 * s));
  if (c > 0) return mulS(v, 0.5);
  // Half a turn: the axis is in the symmetric part.
  const xx = Math.max(0, (m[0] + 1) / 2);
  const yy = Math.max(0, (m[4] + 1) / 2);
  const zz = Math.max(0, (m[8] + 1) / 2);
  let axis: Vec3;
  if (xx >= yy && xx >= zz) axis = [Math.sqrt(xx), (m[1] + m[3]) / 4 / Math.sqrt(xx), (m[2] + m[6]) / 4 / Math.sqrt(xx)];
  else if (yy >= zz) axis = [(m[1] + m[3]) / 4 / Math.sqrt(yy), Math.sqrt(yy), (m[5] + m[7]) / 4 / Math.sqrt(yy)];
  else axis = [(m[2] + m[6]) / 4 / Math.sqrt(zz), (m[5] + m[7]) / 4 / Math.sqrt(zz), Math.sqrt(zz)];
  return mulS(unit(axis), Math.PI);
}

export function fromRotationVector(v: readonly number[]): Mat3 {
  const angle = length(v);
  return angle < 1e-12 ? IDENTITY3 : axisAngle([v[0] / angle, v[1] / angle, v[2] / angle], angle);
}

/** The angle between two rotations in degrees. */
export const angleBetween = (a: Mat3, b: Mat3): number => length(rotationVector(mul3(transpose3(a), b))) / RAD;

/** Part `t` (0..1) of the way from `a` to `b`, the short way round. */
export const mixRotation = (a: Mat3, b: Mat3, t: number): Mat3 => mul3(a, fromRotationVector(mulS(rotationVector(mul3(transpose3(a), b)), t)));

/** Columns made orthogonal and of length 1 again (against drift and scale), keeping the direction of Y. */
export function orthonormal(m: Mat3): Mat3 {
  const y = unit(columnOf(m, 1));
  const z = unit(reject(columnOf(m, 2), y), perpendicular(y));
  return fromColumns(cross(y, z), y, z);
}

/**
 * A bone's rotation as degrees: `x` and `z` are the swing (which way and how far the bone leaves its rest direction: the
 * parts of its rotation vector about the bone's own X and Z axes), `y` the twist about its own length, -180..180. For a
 * rotation about one axis alone these are the angles of `rotation` in pose.set.
 */
export function swingTwist(m: Mat3): Vec3 {
  const direction = columnOf(m, 1);
  const swing = fromTo([0, 1, 0], direction);
  const twist = mul3(transpose3(swing), m);
  const s = rotationVector(swing);
  return [s[0] / RAD, Math.atan2(twist[2], twist[0]) / RAD, s[2] / RAD];
}

/** The rotation with this swing and twist (degrees); the inverse of `swingTwist`. */
export const fromSwingTwist = (angles: readonly number[]): Mat3 => mul3(fromRotationVector([angles[0] * RAD, 0, angles[2] * RAD]), axisAngle([0, 1, 0], angles[1] * RAD));

export const eulerOf = (m: Mat3): Vec3 => matrixEuler(m);
export { eulerMatrix };

/** The rotation part of an affine row-major 3x4 matrix, without its scale. */
export function rotationOf(m: ArrayLike<number>): Mat3 {
  const x = unit([m[0], m[4], m[8]], [1, 0, 0]);
  const y = unit([m[1], m[5], m[9]], [0, 1, 0]);
  const z = unit([m[2], m[6], m[10]], [0, 0, 1]);
  return fromColumns(x, y, z);
}

/** Euler angles of `value` written so that they are as near as possible to `previous` (the same rotation, for keys that are read by people). */
export function nearestEuler(value: Vec3, previous: Vec3 | undefined): Vec3 {
  if (!previous) return value;
  const near = (v: number, p: number) => v + 360 * Math.round((p - v) / 360);
  const a = value.map((v, i) => near(v, previous[i])) as Vec3;
  // Rx Ry Rz = R(x + 180) R(180 - y) R(z + 180).
  const b = [near(value[0] + 180, previous[0]), near(180 - value[1], previous[1]), near(value[2] + 180, previous[2])] as Vec3;
  const cost = (v: Vec3) => Math.abs(v[0] - previous[0]) + Math.abs(v[1] - previous[1]) + Math.abs(v[2] - previous[2]);
  return cost(b) < cost(a) - 1e-6 ? b : a;
}
