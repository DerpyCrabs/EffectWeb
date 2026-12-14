import type { RunKey } from './program.js';
// Tagged, length-delimited values avoid scalar/tuple and number/string collisions.
const scalar = (value: string | number): string =>
  typeof value === 'string' ? `s${JSON.stringify(value)}` : `n${value}`;
export const encodeKey = (key: RunKey): string =>
  Array.isArray(key) ? `a[${key.map(scalar).join(',')}]` : scalar(key as string | number);
export const equalKeys = (a: RunKey, b: RunKey): boolean => encodeKey(a) === encodeKey(b);
/** Structural identity comparison: `Object.is`, or element-wise `Object.is` for array keys. */
export function equalIdentity(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!equalIdentity(a[i], b[i])) return false;
  return true;
}
export const copyKey = (key: RunKey): RunKey =>
  Array.isArray(key) ? Object.freeze([...(key as readonly (string | number)[])]) : key;
export class KeyMap<V> {
  private readonly entries = new Map<string, { key: RunKey; value: V }>();
  get size() {
    return this.entries.size;
  }
  get(key: RunKey): V | undefined {
    return this.entries.get(encodeKey(key))?.value;
  }
  has(key: RunKey): boolean {
    return this.entries.has(encodeKey(key));
  }
  set(key: RunKey, value: V): void {
    this.entries.set(encodeKey(key), { key: copyKey(key), value });
  }
  delete(key: RunKey): boolean {
    return this.entries.delete(encodeKey(key));
  }
  *keys(): IterableIterator<RunKey> {
    for (const entry of this.entries.values()) yield entry.key;
  }
}
