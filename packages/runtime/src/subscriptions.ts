import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import type * as Scope from 'effect/Scope';
import * as Stream from 'effect/Stream';
import { copyKey, encodeKey } from './command-key.js';
import type { RunKey } from './program.js';
import type { UiRuntime } from './runtime.js';

/** One stream per key for as long as the model requests it. Include changing inputs in the key. */
export interface Subscription<Message, R = never> {
  readonly key: RunKey;
  readonly stream: Stream.Stream<Message, never, R | Scope.Scope>;
}

/** The set of streams requested by one model. Construct this with byKey. */
export type Subscriptions<Message, R = never> = Plan<Message, R | Scope.Scope>;

interface Plan<Message, R> {
  readonly items: readonly Subscription<Message, R>[];
  /** @internal */
  readonly create: typeof subscriptionSet;
  /** @internal */
  readonly mapStreams: <B>(
    map: (stream: Subscription<Message, R>['stream'], key: RunKey) => Subscription<B>['stream'],
  ) => Subscriptions<B>;
}

/** Choose streams by structural key. Unchanged keys keep the same resource across publications. */
export function byKey<const Items extends readonly Subscription<unknown, unknown>[]>(
  items: Items,
): Subscriptions<Stream.Success<Items[number]['stream']>, Stream.Services<Items[number]['stream']>>;
export function byKey<Message, R = never>(
  items: readonly Subscription<Message, R>[],
): Subscriptions<Message, R>;
export function byKey<Message, R = never>(
  items: readonly Subscription<Message, R>[],
): Subscriptions<Message, R> {
  // Keep the reconciler out of applications that never declare a subscription.
  return {
    items,
    create: subscriptionSet,
    mapStreams: <B>(
      map: (stream: Subscription<Message, R>['stream'], key: RunKey) => Subscription<B>['stream'],
    ) => byKey<B>(items.map(({ key, stream }) => ({ key, stream: map(stream, key) }))),
  };
}

export type SubscriptionPhase = 'started' | 'stopped' | 'completed' | 'failed';

/** Separate from the command queue: a live feed must never block awaitIdle or collide with a write. */
function subscriptionSet<Message>(
  runtime: Pick<UiRuntime<never>, 'runFork'> | undefined,
  publish: (message: Message, valid: () => boolean) => void,
  report: (error: unknown) => void,
  stopped: () => void,
  observe?: (key: RunKey, phase: SubscriptionPhase) => void,
) {
  type Entry = {
    key: RunKey;
    stream: Subscription<Message>['stream'];
    fiber?: Fiber.Fiber<void>;
    started: boolean;
  };
  let entries = new Map<string, Entry>();
  const retiring = new Set<Entry>();
  let closed = false;

  const replace = (next: Map<string, Entry>) => {
    const previous = entries;
    entries = next;
    // Invalidate every removed key before any finalizer can send another message.
    for (const [id, entry] of previous) {
      if (!next.has(id) && entry.fiber) retiring.add(entry);
    }
    for (const [id, entry] of previous) {
      if (!next.has(id) && entry.fiber) Effect.runFork(Fiber.interrupt(entry.fiber));
    }
    for (const [id, entry] of next) {
      if (entry.started || entries !== next) continue;
      entry.started = true;
      const valid = () => entries.get(id) === entry;
      // The scheduler drains synchronous startup messages before the next transition.
      // A replacement waits for removed streams, including their asynchronous finalizers.
      const pending = [...retiring];
      const read = Effect.gen(function* () {
        for (const old of pending) {
          if (old.fiber) yield* Fiber.await(old.fiber);
        }
        if (!valid()) return;
        observe?.(entry.key, 'started');
        if (!valid()) return;
        yield* Stream.runForEach(entry.stream, (message) =>
          Effect.sync(() => {
            if (valid()) publish(message, valid);
          }),
        );
      });
      const fiber = runtime ? runtime.runFork(read) : Effect.runFork(Effect.scoped(read));
      entry.fiber = fiber;
      // Startup can dispose the owner synchronously, before runFork returns its handle.
      if (!valid()) {
        retiring.add(entry);
        Effect.runFork(Fiber.interrupt(fiber));
      }
      fiber.addObserver((exit) => {
        delete entry.fiber;
        retiring.delete(entry);
        const failed = exit._tag === 'Failure' && !Cause.hasInterruptsOnly(exit.cause);
        observe?.(entry.key, failed ? 'failed' : valid() ? 'completed' : 'stopped');
        if (failed) report(exit.cause);
        stopped();
      });
    }
  };
  return {
    prepare(items: Subscriptions<Message>['items']) {
      const next = new Map<string, Entry>();
      for (const item of items) {
        const id = encodeKey(item.key);
        if (next.has(id)) throw new Error('Duplicate subscription key ' + JSON.stringify(item.key));
        next.set(
          id,
          entries.get(id) ?? { key: copyKey(item.key), stream: item.stream, started: false },
        );
      }
      return () => {
        if (!closed) replace(next);
      };
    },
    busy: () => retiring.size !== 0,
    dispose() {
      closed = true;
      replace(new Map());
    },
  };
}
