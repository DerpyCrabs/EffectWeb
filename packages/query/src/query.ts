import type * as Effect from 'effect/Effect';
import type * as Scope from 'effect/Scope';
import { registerQuery, queryDefinition, type QueryDefinition } from './query-internals.js';

/** Canonical data identity: plain objects, dense arrays, and finite scalar values. */
export type QueryKey =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly QueryKey[]
  | { readonly [key: string]: QueryKey };

const encodedFrozen = new WeakMap<object, string>();

function quoteKeyString(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 34 || code === 92 || (code >= 0xd800 && code <= 0xdfff))
      return JSON.stringify(value);
  }
  return `"${value}"`;
}

/** Shared by cache lookup and resource reconciliation. Object property order is irrelevant. */
export function encodeQueryKey(key: QueryKey): string {
  if (key === undefined) return 'u';
  if (key === null) return 'n';
  if (typeof key === 'string') return `s${quoteKeyString(key)}`;
  if (typeof key === 'boolean') return key ? 'b1' : 'b0';
  if (typeof key === 'number') {
    if (!Number.isFinite(key)) throw new TypeError('Query keys require finite numbers.');
    return Object.is(key, -0) ? 'd-0' : `d${key}`;
  }
  if (typeof key !== 'object') throw new TypeError('Unsupported query key value.');
  const cached = encodedFrozen.get(key);
  if (cached !== undefined) return cached;

  let ancestors: Set<object> | undefined;
  let allFrozen = true;

  const encode = (value: QueryKey, parent: object | undefined): string => {
    if (value === undefined) return 'u';
    if (value === null) return 'n';
    if (typeof value === 'string') return `s${quoteKeyString(value)}`;
    if (typeof value === 'boolean') return value ? 'b1' : 'b0';
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new TypeError('Query keys require finite numbers.');
      return Object.is(value, -0) ? 'd-0' : `d${value}`;
    }
    if (typeof value !== 'object') throw new TypeError('Unsupported query key value.');
    const hit = encodedFrozen.get(value);
    if (hit !== undefined) return hit;
    if (value === parent || ancestors?.has(value))
      throw new TypeError('Query keys cannot contain cycles.');
    const isArr = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if (
      isArr ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      throw new TypeError('Query keys require plain objects and arrays.');
    if (Object.getOwnPropertySymbols(value).length > 0)
      throw new TypeError('Query keys cannot contain symbol properties.');
    const frozen = Object.isFrozen(value);
    if (!frozen) allFrozen = false;
    const prevAllFrozen = allFrozen;
    if (frozen) allFrozen = true;
    const useSet = parent !== undefined;
    if (useSet) {
      if (!ancestors) {
        ancestors = new Set<object>();
        ancestors.add(parent);
      }
      ancestors.add(value);
    }
    let result: string;
    try {
      const names = Object.getOwnPropertyNames(value);
      if (isArr) {
        const len = value.length;
        if (names.length !== len + 1 || names[len] !== 'length') {
          for (let i = 0; i < names.length; i++) {
            const name = names[i]!;
            if (name === 'length') continue;
            const descriptor = Object.getOwnPropertyDescriptor(value, name)!;
            if (!descriptor.enumerable || !('value' in descriptor))
              throw new TypeError('Query keys require enumerable data properties.');
          }
          throw new TypeError('Query keys require dense arrays without extra properties.');
        }
        let out = 'a[';
        for (let i = 0; i < len; i++) {
          const name = names[i]!;
          const descriptor = Object.getOwnPropertyDescriptor(value, name)!;
          if (!descriptor.enumerable || !('value' in descriptor))
            throw new TypeError('Query keys require enumerable data properties.');
          if (name !== String(i))
            throw new TypeError('Query keys require dense arrays without extra properties.');
          if (i > 0) out += ',';
          out += encode(descriptor.value as QueryKey, value);
        }
        result = `${out}]`;
      } else {
        const len = names.length;
        if (len === 2) {
          if (names[0]! > names[1]!) {
            const tmp = names[0]!;
            names[0] = names[1]!;
            names[1] = tmp;
          }
        } else if (len > 2) {
          names.sort();
        }
        let out = 'o{';
        for (let i = 0; i < len; i++) {
          const name = names[i]!;
          const descriptor = Object.getOwnPropertyDescriptor(value, name)!;
          if (!descriptor.enumerable || !('value' in descriptor))
            throw new TypeError('Query keys require enumerable data properties.');
          if (i > 0) out += ',';
          out += `${quoteKeyString(name)}:${encode(descriptor.value as QueryKey, value)}`;
        }
        result = `${out}}`;
      }
    } finally {
      if (useSet) ancestors!.delete(value);
    }
    if (frozen && allFrozen) encodedFrozen.set(value, result);
    if (!prevAllFrozen) allFrozen = false;
    return result;
  };
  return encode(key, undefined);
}

/** Data-only request arguments. Services belong in the Effect environment. */
export type QueryArgs<A> = A extends string | number | boolean | null | undefined
  ? A
  : A extends (...args: never[]) => unknown
    ? never
    : A extends object
      ? { readonly [K in keyof A]: K extends symbol ? never : QueryArgs<A[K]> }
      : never;

declare const queryType: unique symbol;
/** An opaque typed definition. Every request argument participates in cache identity. */
export interface Query<Args, A, E = never, R = never> {
  readonly name: string;
  readonly [queryType]: (args: Args) => Effect.Effect<A, E, R | Scope.Scope>;
}

type Definition<Args, A, E, R> = Omit<QueryDefinition<Args, A, E, R>, 'staleTime'> & {
  readonly staleTime?: number;
  /** A query is identified by its name and every argument; a custom key could reuse another request's result. */
  readonly key?: 'Remove key: a query is identified by its name and every argument';
};

/** Encode the complete argument value explicitly when its representation is not plain data. */
export type QueryEncoding<Args> = [Args] extends [QueryArgs<Args>]
  ? { readonly encode?: (args: Args) => QueryKey }
  : { readonly encode: (args: Args) => QueryKey };

/** Shared identity contract for lookup, selection, writes, invalidation and pagination. */
export function encodeQueryArguments<Args, A, E, R>(
  definition: Query<Args, A, E, R>,
  args: Args,
): string {
  const config = queryDefinition(definition);
  return encodeQueryKey(config.encode ? config.encode(args as Args) : (args as QueryKey));
}

export function query<Args, A, E = never, R = never>(
  definition: Definition<Args, A, E, R> & { readonly encode: (args: Args) => QueryKey },
): Query<Args, A, E, R>;
export function query<Args, A, E = never, R = never>(
  definition: Definition<Args, A, E, R> & QueryEncoding<Args>,
): Query<Args, A, E, R>;
export function query<A, E = never, R = never>(
  definition: Definition<true, A, E, R> & {
    readonly load: () => Effect.Effect<A, E, R | Scope.Scope>;
  },
): Query<true, A, E, R>;
export function query<Args, A, E = never, R = never>(
  definition: Definition<Args, A, E, R>,
): Query<Args, A, E, R> {
  const staleTime = definition.staleTime ?? Infinity;
  if (Number.isNaN(staleTime) || staleTime < 0)
    throw new RangeError('Query staleTime must be nonnegative.');
  const result = Object.freeze({ name: definition.name }) as Query<Args, A, E, R>;
  registerQuery(
    result,
    Object.freeze({
      ...definition,
      ...(definition.groups ? { groups: Object.freeze([...definition.groups]) } : {}),
      staleTime,
    }),
  );
  return result;
}

declare const groupType: unique symbol;
export type QueryGroup = symbol & { readonly [groupType]: true };
/** Invalidation identity; equal diagnostic names do not share membership. */
export const queryGroup = (name: string): QueryGroup => Symbol(name) as QueryGroup;
