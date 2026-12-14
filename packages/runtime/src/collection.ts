import { shareData } from './sharing.js';
export type Identity = string | number;

export interface Rows<A> {
  readonly items: readonly A[];
  readonly identity: (item: A, index: number) => Identity;
  readonly length: number;
  /** Set by collection helpers whose rows were checked for duplicate identities. */
  readonly validated?: true;
  filter(predicate: (item: A, index: number) => boolean): Rows<A>;
  slice(start?: number, end?: number): Rows<A>;
}

// Keys are retained only with their immutable rows; custom Rows still validate at render time.
const rowIdentities = new WeakMap<object, readonly Identity[]>();
export function identitiesOf<A>(
  rows: Rows<A>,
  previous?: readonly Identity[],
): readonly Identity[] {
  return (
    rowIdentities.get(rows) ??
    (rows.validated
      ? Array.from(rows.items, (item, index) => rows.identity(item, index))
      : validateIdentities(rows.items, (item, index) => rows.identity(item, index), previous))
  );
}

const emptyIdentities: readonly Identity[] = [];
/** Validate without retaining values. Positions are zero-based array indices. */
function validateIdentities<A>(
  items: readonly A[],
  identity: (item: A, index: number) => Identity,
  previous?: readonly Identity[],
): readonly Identity[] {
  const len = items.length;
  if (len === 0) return emptyIdentities;
  // A matching prefix of previously unique keys is itself unique. Evaluate the key exactly
  // once per item, but build a duplicate index only when the sequence actually changes.
  if (len === 1 && !previous) return [identity(items[0]!, 0)];
  let seen: Set<Identity> | undefined;
  let keys: Identity[] | undefined;
  for (let index = 0; index < len; index++) {
    const key = identity(items[index]!, index);
    if (!seen && previous && index < previous.length && Object.is(previous[index], key)) {
      continue;
    }
    if (!seen || !keys) {
      seen = new Set();
      keys = previous ? previous.slice(0, index) : [];
      for (let i = 0; i < index; i++) seen.add(keys[i]!);
    }
    if (seen.has(key)) {
      const duplicate =
        typeof key === 'number' && Number.isNaN(key)
          ? keys.findIndex((existing) => typeof existing === 'number' && Number.isNaN(existing))
          : keys.indexOf(key);
      throw new Error(
        `Duplicate collection identity ${JSON.stringify(key)} at indices ${duplicate} and ${index}. Identity must be unique within the collection; use a composite domain identity when IDs are only locally unique.`,
      );
    }
    seen.add(key);
    keys.push(key);
  }
  if (keys) return keys;
  return previous?.length === len ? previous : (previous?.slice(0, len) ?? emptyIdentities);
}

class ValidatedRows<A> implements Rows<A> {
  readonly length: number;
  readonly validated = true as const;
  constructor(
    readonly items: readonly A[],
    readonly identity: (item: A, index: number) => Identity,
    private readonly wrap: (items: readonly A[]) => Rows<A>,
  ) {
    this.length = items.length;
  }
  filter(predicate: (item: A, index: number) => boolean): Rows<A> {
    return this.wrap(this.items.filter(predicate));
  }
  slice(start?: number, end?: number): Rows<A> {
    return this.wrap(this.items.slice(start, end));
  }
}

class KeyedRows<A> implements Rows<A> {
  readonly length: number;
  constructor(
    readonly items: readonly A[],
    readonly identity: (item: A, index: number) => Identity,
  ) {
    this.length = items.length;
  }
  filter(predicate: (item: A, index: number) => boolean): Rows<A> {
    return new KeyedRows(this.items.filter(predicate), this.identity);
  }
  slice(start?: number, end?: number): Rows<A> {
    return new KeyedRows(this.items.slice(start, end), this.identity);
  }
}

/** Cached, validated rows for one identity. Sharing lives in `collection` so lists do not pull it in. */
function keyedRows<A>(identity: (item: A, index: number) => Identity) {
  const cache = new WeakMap<readonly A[], Rows<A>>();
  const validated = new WeakMap<readonly A[], readonly Identity[]>();
  // Weakly retain the few most recent validated key sequences so editing items in an
  // immutable list reuses the proven unique key sequence without rebuilding a Set.
  const recent: WeakRef<readonly Identity[]>[] = [];
  const matchRecent = (length: number): readonly Identity[] | undefined => {
    for (let i = recent.length - 1; i >= 0; i--) {
      const candidate = recent[i]!.deref();
      if (!candidate) {
        recent.splice(i, 1);
        continue;
      }
      if (candidate.length === length) return candidate;
    }
    return undefined;
  };
  const remember = (identities: readonly Identity[]) => {
    if (!identities.length) return;
    for (let i = recent.length - 1; i >= 0; i--) {
      const candidate = recent[i]!.deref();
      if (!candidate || candidate === identities) recent.splice(i, 1);
    }
    if (recent.length >= 4) recent.shift();
    recent.push(new WeakRef(identities));
  };
  const validate = (items: readonly A[]) => {
    let identities = validated.get(items);
    if (!identities) {
      identities = validateIdentities(items, identity, matchRecent(items.length));
      validated.set(items, identities);
      remember(identities);
    }
    return identities;
  };
  const from = (items: readonly A[]): Rows<A> => {
    const cached = cache.get(items);
    if (cached) return cached;
    const identities = validate(items);
    const rows = new ValidatedRows(items, identity, from);
    rowIdentities.set(rows, identities);
    cache.set(items, rows);
    return rows;
  };
  return Object.assign(from, { validate });
}
function makeCollection<A>(identity: (item: A, index: number) => Identity) {
  const from = keyedRows(identity);
  const validate = from.validate;
  const comparisons = new WeakMap<readonly A[], WeakMap<readonly A[], readonly A[]>>();
  function share<B extends A>(this: void, previous: readonly B[], next: B[]): B[];
  function share<B extends A>(this: void, previous: readonly B[], next: readonly B[]): readonly B[];
  function share<B extends A>(
    this: void,
    previous: readonly B[],
    next: readonly B[],
  ): readonly B[] {
    const previousKeys = validate(previous);
    const nextKeys = validate(next);
    if (previous === next) return previous;
    let pairs = comparisons.get(previous);
    const cached = pairs?.get(next);
    if (cached) return cached as readonly B[];
    let byIdentity: Map<Identity, B> | undefined;
    let result: B[] | undefined;
    let equal = previous.length === next.length;
    for (let index = 0; index < next.length; index++) {
      // With every previous key matched in order, validation guarantees the tail is new.
      if (index >= previous.length && !byIdentity) break;
      const item = next[index]!;
      if (index < previous.length && Object.is(previous[index], item)) continue;
      const key = nextKeys[index]!;
      let old = previous[index];
      if (index >= previous.length || !Object.is(previousKeys[index], key)) {
        if (!byIdentity) {
          byIdentity = new Map();
          for (let i = 0; i < previous.length; i++) byIdentity.set(previousKeys[i]!, previous[i]!);
        }
        old = byIdentity.get(key);
      }
      const value = old === undefined ? item : shareData(old, item);
      if (!Object.is(value, previous[index])) equal = false;
      if (!Object.is(value, item) && !result) result = next.slice();
      if (result) result[index] = value;
    }
    const shared = equal ? previous : (result ?? next);
    if (!pairs) {
      pairs = new WeakMap();
      comparisons.set(previous, pairs);
    }
    pairs.set(next, shared);
    return shared;
  }
  return { from, share };
}

export interface Collection<A> {
  /** Identity reads `A`; rows keep the full type of the items supplied. */
  from<B extends A = A>(this: void, items: readonly B[]): Rows<B>;
  /** Reuse the previous row objects whose identity and data are unchanged. */
  share<B extends A>(this: void, previous: readonly B[], next: B[]): B[];
  share<B extends A>(this: void, previous: readonly B[], next: readonly B[]): readonly B[];
}

export function collection<A>(identity: (item: A, index: number) => Identity): Collection<A> {
  // Snapshot changes access permissions, not runtime representation. The implementation
  // only borrows supplied items, and never inserts values of a wider type.
  return makeCollection(identity) as unknown as Collection<A>;
}

/** Rows keyed by an inline identity, for `list(rows, identity, render)`. Nothing is cached. */
export function keyed<A>(
  items: readonly A[],
  identity: (item: A, index: number) => Identity,
): Rows<A> {
  return new KeyedRows(items, identity);
}

const positionIdentity = (_item: unknown, index: number): Identity => index;
const positionalArrays: (readonly number[] | undefined)[] = [emptyIdentities as readonly number[]];
function positionalIdentities(length: number): readonly Identity[] {
  if (length <= 128) {
    let cached = positionalArrays[length];
    if (!cached) {
      const next: number[] = [];
      for (let i = 0; i < length; i++) next.push(i);
      positionalArrays[length] = cached = next;
    }
    return cached;
  }
  const next: number[] = [];
  for (let i = 0; i < length; i++) next.push(i);
  return next;
}
const sequenceCache = new WeakMap<readonly unknown[], Rows<unknown>>();
const wrapSequence = (items: readonly unknown[]): Rows<unknown> => {
  let cached = sequenceCache.get(items);
  if (!cached) {
    cached = new ValidatedRows(items, positionIdentity, wrapSequence);
    rowIdentities.set(cached, positionalIdentities(items.length));
    sequenceCache.set(items, cached);
  }
  return cached;
};
/** Use positional identity for ordered values without stable entity IDs. */
export function sequence<A>(items: readonly A[]): Rows<A> {
  return wrapSequence(items) as Rows<A>;
}

const empty: readonly never[] = [];
const identified = /* @__PURE__ */ keyedRows<{ readonly id: Identity }>((item, index) => {
  if (item.id === undefined || item.id === null)
    throw new Error(
      `entities() row at index ${index} has no id. Give every row an id, or key the rows with list(rows, identity, render).`,
    );
  return item.id;
});
/** Rows keyed by their domain IDs. Reuses the wrapper for the same immutable array. */
export function entities<A extends { readonly id: Identity }>(
  items: readonly A[] | undefined,
): Rows<A> {
  // The collection retains, filters and slices supplied items; it never inserts wider values.
  return identified(items ?? empty) as unknown as Rows<A>;
}
