import { equalIdentity } from './command-key.js';
import { profiling, profileCall, profileResource } from './profile.js';
import { measurementLifetime, type DomLifetime } from './dom-measurement.js';
export type { DomLifetime, DomMeasurement } from './dom-measurement.js';
import { reportError, reportSafely, type ReportError } from './errors.js';
import * as Cause from 'effect/Cause';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';
import * as Exit from 'effect/Exit';
import type { UiRuntime } from './runtime.js';
import type { Settlement } from './settlement.js';
export { Portal, type PortalProps } from './dom.js';
/** Setup may return nothing, a cleanup, a disposable, or an Effect finalized with the element. */
type Work =
  | void
  | (() => void)
  | { update: () => void }
  | { dispose: () => void; update?: () => void }
  | Effect.Effect<unknown, unknown, Scope.Scope>;
const prepareMountKey = Symbol.for('effectweb/prepareMount');
const attachMountKey = Symbol.for('effectweb/attachMount');
export interface DomMount<T extends Element = Element> {
  readonly identity: unknown;
  readonly data: unknown;
  readonly acquire: (element: T, input: () => unknown, lifetime: DomLifetime) => Work;
}
/** Element-owned work. Changed acquisition functions replace and interrupt the prior lifetime. */
export function domMount<T extends Element>(
  start: (element: T, lifetime: DomLifetime) => Work,
): DomMount<T> {
  return {
    identity: start,
    data: undefined,
    acquire: (element, _input, lifetime) => start(element, lifetime),
    [attachMountKey]: attachMount,
  } as DomMount<T>;
}
/**
 * A DOM lifecycle that follows changing data. Setup runs once; return `{ update }` (plus `dispose` for cleanup) and
 * read the current data through `input()` in `update`, or read `input()` inside the handlers it
 * adds. Pass `{ identity: key }` to reacquire when the key changes. A value read into a variable during setup never changes (EW3008).
 */
export function domBinding<T extends Element, A>(
  data: A,
  acquire: (element: T, input: () => A, lifetime: DomLifetime) => Work,
  options?: { readonly identity: unknown },
): DomMount<T> {
  return {
    identity: options ? options.identity : acquire,
    data,
    acquire: (element, input, lifetime) => acquire(element, input as () => A, lifetime),
    [attachMountKey]: attachMount,
  } as DomMount<T>;
}

export type DomMountInput<T extends Element = Element> =
  | DomMount<T>
  | readonly DomMountInput<T>[]
  | undefined;
const composedIdentity = Symbol('composed mounts');
function flattenMounts<T extends Element>(
  bindings: readonly DomMountInput<T>[],
): (DomMount<T> | undefined)[] {
  const result: (DomMount<T> | undefined)[] = [];
  const visit = (item: DomMountInput<T>) => {
    if (Array.isArray(item)) {
      const nested = item as readonly DomMountInput<T>[];
      for (let i = 0; i < nested.length; i++) visit(nested[i]);
    } else {
      result.push(item as DomMount<T> | undefined);
    }
  };
  for (let i = 0; i < bindings.length; i++) visit(bindings[i]);
  return result;
}

/** Attach independently replaceable element lifetimes to one native `use` slot. */
export function composeMounts<T extends Element>(
  bindings: readonly DomMountInput<T>[],
): DomMount<T> {
  return {
    identity: composedIdentity,
    data: flattenMounts(bindings),
    acquire: () => {},
    [prepareMountKey]: prepareComposedMount,
    [attachMountKey]: attachMount,
  } as DomMount<T>;
}

interface MountLifetime<T extends Element> {
  readonly closed: Effect.Effect<void>;
  readonly start: () => void;
  readonly close: () => Effect.Effect<void>;
  readonly update: (mount: DomMount<T>) => boolean;
  readonly dispose: (exit?: Exit.Exit<unknown, unknown>) => void;
}

function prepareComposedMount<T extends Element>(
  element: T,
  mount: DomMount<T>,
  report: ReportError,
  runtime: UiRuntime<never> | undefined,
  onClosed: (() => void) | undefined,
): MountLifetime<T> {
  let bindings = mount.data as readonly (DomMount<T> | undefined)[];
  const slots: Array<MountLifetime<T> | undefined> = [];
  const pendingClose = new Set<MountLifetime<T>>();
  let completed: Deferred.Deferred<void> | undefined;
  let closedEffect: Effect.Effect<void> | undefined;
  let started = false;
  let disposed = false;
  let reconciling = false;
  let changed = false;
  let finished = false;
  const finish = () => {
    if (!finished && disposed && pendingClose.size === 0) {
      finished = true;
      if (completed) Deferred.doneUnsafe(completed, Effect.void);
      onClosed?.();
    }
  };
  const getClosed = (): Effect.Effect<void> => {
    if (finished) return Effect.void;
    if (!closedEffect) {
      completed = Deferred.makeUnsafe<void>();
      closedEffect = Deferred.await(completed);
    }
    return closedEffect;
  };
  const release = (lifetime: MountLifetime<T> | undefined, exit?: Exit.Exit<unknown, unknown>) => {
    try {
      lifetime?.dispose(exit);
    } catch (error) {
      reportSafely(report, error);
    }
  };
  const dispose = (exit?: Exit.Exit<unknown, unknown>) => {
    if (disposed) return;
    disposed = true;
    for (let index = slots.length - 1; index >= 0; index--) release(slots[index], exit);
    slots.length = 0;
    finish();
  };
  const reconcile = () => {
    if (disposed || !started) return;
    if (reconciling) {
      changed = true;
      return;
    }
    reconciling = true;
    try {
      do {
        changed = false;
        const nextBindings = bindings;
        for (let index = 0; index < Math.max(slots.length, nextBindings.length); index++) {
          const next = nextBindings[index];
          const previous = slots[index];
          if (next && previous?.update(next)) {
            if (disposed || changed) break;
            continue;
          }
          slots[index] = undefined;
          release(previous);
          if (disposed || changed) break;
          if (next) {
            const lifetime = prepareMount(element, next, report, runtime, () => {
              pendingClose.delete(lifetime);
              finish();
            });
            slots[index] = lifetime;
            pendingClose.add(lifetime);
            lifetime.start();
            if (disposed || changed) break;
          }
        }
        if (!changed && !disposed) slots.length = nextBindings.length;
      } while (changed && !disposed);
    } catch (error) {
      dispose(Exit.die(error));
      throw error;
    } finally {
      reconciling = false;
    }
  };
  return {
    get closed() {
      return getClosed();
    },
    start: () => {
      if (started || disposed) return;
      started = true;
      reconcile();
    },
    update: (next) => {
      if (disposed || next.identity !== composedIdentity) return false;
      bindings = next.data as readonly (DomMount<T> | undefined)[];
      reconcile();
      return true;
    },
    dispose,
    close: () =>
      Effect.suspend(() => {
        dispose();
        return getClosed();
      }),
  };
}

/** Allocate the lifetime before acquisition so reentrant publications can update or close it. */
const noCleanup = () => {};
export function prepareMount<T extends Element>(
  element: T,
  mount: DomMount<T>,
  report: ReportError = reportError,
  runtime?: UiRuntime<never>,
  onClosed?: () => void,
): MountLifetime<T> {
  const custom = (mount as { readonly [prepareMountKey]?: typeof prepareMount })[prepareMountKey];
  if (custom && custom !== prepareMount) return custom(element, mount, report, runtime, onClosed);
  const profileTarget =
    profiling &&
    (typeof mount.identity === 'function' ||
      (typeof mount.identity === 'object' && mount.identity !== null))
      ? mount.identity
      : mount.acquire;
  let profileRelease: (() => void) | undefined;
  let measurements: ReturnType<typeof measurementLifetime> | undefined;
  const domLifetime: DomLifetime = {
    measure: (work) => {
      measurements ??= measurementLifetime(element, report);
      if (disposed) measurements.dispose();
      return measurements.lifetime.measure(work);
    },
  };
  let data = mount.data;
  let work: Exclude<Work, void> | undefined;
  let fiber: Fiber.Fiber<unknown, unknown> | undefined;
  let resourceScope: Scope.Closeable | undefined;
  let started = false;
  let disposed = false;
  let released = false;
  let closingExit: Exit.Exit<unknown, unknown> | undefined;
  let changedDuringSetup = false;
  let completed: Deferred.Deferred<void> | undefined;
  let closedEffect: Effect.Effect<void> | undefined;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    profileRelease?.();
    if (completed) Deferred.doneUnsafe(completed, Effect.void);
    onClosed?.();
  };
  const getClosed = (): Effect.Effect<void> => {
    if (finished) return Effect.void;
    if (!closedEffect) {
      completed = Deferred.makeUnsafe<void>();
      closedEffect = Deferred.await(completed);
    }
    return closedEffect;
  };
  const release = (exit: Exit.Exit<unknown, unknown> = Exit.void) => {
    closingExit ??= exit;
    measurements?.dispose();
    if (released || work === undefined || (Effect.isEffect(work) && !fiber)) return;
    released = true;
    if (fiber) {
      // Acquisition may finish successfully while its resources remain mounted.
      // Join acquisition before releasing its scope, including async finalizers.
      const ownedScope = resourceScope!;
      Effect.runFork(
        Effect.gen(function* () {
          yield* Fiber.interrupt(fiber!);
          yield* Scope.close(ownedScope, closingExit!);
        }),
      ).addObserver((exit) => {
        if (exit._tag === 'Failure') reportSafely(report, exit.cause);
        finish();
      });
    } else {
      try {
        if (typeof work === 'function') {
          if (profiling) profileCall(profileTarget, 'binding', 'dispose', work);
          else work();
        } else if ('dispose' in work) {
          if (profiling)
            profileCall(profileTarget, 'binding', 'dispose', () =>
              (work as { dispose: () => void }).dispose(),
            );
          else work.dispose();
        }
      } finally {
        finish();
      }
    }
  };
  const dispose = (exit: Exit.Exit<unknown, unknown> = Exit.void) => {
    if (disposed) return;
    disposed = true;
    measurements?.dispose();
    if (!started) finish();
    else release(exit);
  };
  return {
    get closed() {
      return getClosed();
    },
    start() {
      if (started || disposed) return;
      started = true;
      try {
        // Setup without a cleanup still settles close() through the synchronous release path.
        if (profiling) profileRelease = profileResource(profileTarget);
        work =
          (profiling
            ? profileCall(profileTarget, 'binding', 'acquire', () =>
                mount.acquire(element, () => data, domLifetime),
              )
            : mount.acquire(element, () => data, domLifetime)) ?? noCleanup;
        if (typeof work === 'object' && work !== null && Effect.isEffect(work)) {
          resourceScope = Scope.makeUnsafe();
          const acquisition = Scope.provide(work, resourceScope);
          fiber = runtime
            ? runtime.runFork(acquisition)
            : Effect.runFork(Effect.scoped(acquisition));
          fiber.addObserver((exit) => {
            // User reporting may synchronously unmount; retain the acquisition failure first.
            if (exit._tag === 'Failure') closingExit ??= exit;
            if (exit._tag === 'Failure' && (!disposed || !Cause.hasInterruptsOnly(exit.cause)))
              reportSafely(report, exit.cause);
            if (exit._tag === 'Failure') release(exit);
          });
        }
        if (disposed) release();
        else if (changedDuringSetup && !fiber && typeof work === 'object' && 'update' in work) {
          if (profiling)
            profileCall(profileTarget, 'binding', 'update', () =>
              (work as { update?: () => void }).update?.(),
            );
          else work.update?.();
        }
      } catch (error) {
        dispose(Exit.die(error));
        if (work === undefined) finish();
        throw error;
      }
    },
    close: () =>
      Effect.suspend(() => {
        dispose();
        return getClosed();
      }),
    update(next: DomMount<T>) {
      if (disposed || !equalIdentity(next.identity, mount.identity)) return false;
      const previous = data;
      data = next.data;
      if (sameBindingData(previous, next.data)) return true;
      measurements?.update();
      if (started && work === undefined) changedDuringSetup = true;
      else if (!fiber && typeof work === 'object' && work && 'update' in work) {
        if (profiling)
          profileCall(profileTarget, 'binding', 'update', () =>
            (work as { update?: () => void }).update?.(),
          );
        else work.update?.();
      }
      return true;
    },
    dispose,
  };
}
// Acquisitions wait for the publication to finish inserting content, then start together in one
// microtask, deepest element first: a binding that measures its element at acquisition sees
// the bindings of every descendant already applied, whatever order the markup registered them.
const pendingAcquisitions: Array<{ element: Element; acquire: () => void; depth: number }> = [];
let acquisitionsQueued = false;
function depth(element: Element) {
  let count = 0;
  for (let node: Node | null = element.parentNode; node; node = node.parentNode) count++;
  return count;
}
function scheduleAcquisition(element: Element, acquire: () => void) {
  pendingAcquisitions.push({ element, acquire, depth: 0 });
  if (acquisitionsQueued) return;
  acquisitionsQueued = true;
  queueMicrotask(() => {
    acquisitionsQueued = false;
    // An acquisition that republishes schedules replacements for the next microtask, as a
    // single deferred acquisition did, so reentrant starts cannot chain inside one drain.
    const batch = pendingAcquisitions.splice(0);
    if (batch.length === 1) {
      batch[0]!.acquire();
      return;
    }
    for (let i = 0; i < batch.length; i++) batch[i]!.depth = depth(batch[i]!.element);
    batch.sort((a, b) => b.depth - a.depth);
    for (let i = 0; i < batch.length; i++) batch[i]!.acquire();
  });
}
function sameBindingData(previous: unknown, next: unknown): boolean {
  if (Object.is(previous, next)) return true;
  if (
    previous === null ||
    next === null ||
    typeof previous !== 'object' ||
    typeof next !== 'object'
  )
    return false;
  const proto: unknown = Object.getPrototypeOf(next);
  if ((proto !== Object.prototype && proto !== null) || Object.getPrototypeOf(previous) !== proto)
    return false;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  let count = 0;
  for (const key in after) {
    if (!Object.hasOwn(before, key) || !Object.is(before[key], after[key])) return false;
    count++;
  }
  for (const _ in before) count--;
  return count === 0;
}
function normalizeMount<T extends Element>(value: DomMountInput<T>): DomMount<T> | undefined {
  return Array.isArray(value)
    ? composeMounts(value as readonly DomMountInput<T>[])
    : (value as DomMount<T> | undefined);
}
function attachMount<T extends Element>(
  scope: {
    readonly disposed: boolean;
    readonly report: ReportError;
    readonly settlement: Settlement;
    readonly cleanups: Array<() => void>;
  },
  element: T,
  initial: Exclude<DomMountInput<T>, undefined>,
) {
  let generation = 0;
  let active: MountLifetime<T> | undefined;
  scope.cleanups.push(() => {
    generation++;
    active?.dispose(scope.settlement.exit);
    active = undefined;
  });
  const update = (raw: DomMountInput<T>) => {
    const mount = normalizeMount(raw);
    if (mount && active?.update(mount)) return;
    const token = ++generation;
    active?.dispose();
    active = undefined;
    if (!mount) return;
    scheduleAcquisition(element, () => {
      if (!scope.disposed && token === generation) {
        const finished = scope.settlement.begin();
        try {
          const acquired = prepareMount(
            element,
            mount,
            scope.report,
            scope.settlement.runtime,
            finished,
          );
          if (scope.disposed || token !== generation) acquired.dispose();
          else {
            active = acquired;
            acquired.start();
          }
        } catch (error) {
          finished();
          reportSafely(scope.report, error);
        }
      }
    });
  };
  update(initial);
  return update;
}
export function startMount<T extends Element>(
  element: T,
  mount: DomMount<T>,
  report: ReportError = reportError,
  runtime?: UiRuntime<never>,
) {
  const lifetime = prepareMount(element, mount, report, runtime);
  lifetime.start();
  return lifetime;
}
