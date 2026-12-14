import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Queue from 'effect/Queue';
import * as Scheduler from 'effect/Scheduler';
import * as Stream from 'effect/Stream';
import { copyKey, equalKeys } from './command-key.js';
import { mountViewWithSettlement, type Mounted, type View } from './dom.js';
import {
  createProgram,
  runProgramStream,
  type ProgramEvent,
  type RunKey,
  type RunningProgram,
  type Transition,
} from './program.js';
import { uiRuntime } from './runtime.js';
import { Settlement } from './settlement.js';
import type { Subscriptions } from './subscriptions.js';

/** The same initial state and pure transitions as a program. No live services are needed. */
export interface TestProgram<Model, Message, R = never> {
  readonly initial: Model;
  readonly update: (model: Model, message: Message) => Transition<Model, Message, R>;
  readonly subscriptions?: (model: Model) => Subscriptions<Message, R>;
}

/** One admitted run. A handle can never complete a later run with the same key. */
export type PendingWork<Message> = { readonly key: RunKey } & (
  | { readonly kind: 'effect'; readonly resolve: (message?: Message) => void }
  | {
      readonly kind: 'stream' | 'subscription';
      readonly emit: (message: Message) => void;
      readonly end: () => void;
    }
);

/** A controlled program with an optional DOM tree. Closing the host releases both. */
export interface TestHost<Model, Message> extends RunningProgram<Model, Message> {
  readonly pending: (key?: RunKey) => readonly PendingWork<Message>[];
  readonly events: () => readonly ProgramEvent<Model, Message>[];
  readonly settle: () => void;
  /** Check the current model, then each publication. Fails if the host closes first. */
  readonly waitFor: (matches: (model: Model) => boolean) => Effect.Effect<Model, Error>;
  readonly mount: (parent: Node, view: View<Model, Message>) => void;
}

/**
 * Run the real reducer and command policies without executing the root's command or subscription
 * bodies. Drive admitted effects and streams through pending(). settle() flushes runnable work,
 * leaving outstanding requests and live subscriptions alone. Nested views use their real lifetimes.
 */
export function testHost<Model, Message, R = never>(
  definition: TestProgram<Model, Message, R>,
): TestHost<Model, Message> {
  const active = new Set<PendingWork<Message>>();
  const events: ProgramEvent<Model, Message>[] = [];
  const problems: unknown[] = [];
  const report = (error: unknown) => {
    problems.push(error);
  };
  const jobs = new Set<() => void>();
  const scheduler = new Scheduler.MixedScheduler('sync', (run) => {
    jobs.add(run);
    // Let awaited teardown make progress even if no more explicit steps are taken.
    queueMicrotask(() => {
      if (jobs.delete(run)) run();
    });
    return () => {
      jobs.delete(run);
    };
  });
  const runtime = uiRuntime(Context.make(Scheduler.Scheduler, scheduler));
  const settle = () => {
    let budget = 10000;
    for (const run of jobs) {
      if (--budget < 0) throw new Error('TestHost exceeded 10000 scheduled tasks');
      jobs.delete(run);
      run();
    }
    if (problems.length)
      throw new AggregateError(problems.splice(0), 'TestHost encountered a defect');
  };
  const checkActive = (work: PendingWork<Message>) => {
    if (!active.has(work))
      throw new Error('Work is no longer pending: ' + JSON.stringify(work.key));
  };
  const request = (key: RunKey) =>
    Effect.callback<Message | void>((resume) => {
      const work: PendingWork<Message> = {
        key: copyKey(key),
        kind: 'effect',
        resolve(message) {
          checkActive(work);
          active.delete(work);
          resume(Effect.succeed(message));
          settle();
        },
      };
      active.add(work);
      return Effect.sync(() => {
        active.delete(work);
      });
    });
  const feed = (key: RunKey, kind: 'stream' | 'subscription') =>
    Stream.callback<Message>((queue) =>
      Effect.gen(function* () {
        const work: PendingWork<Message> = {
          key: copyKey(key),
          kind,
          emit(message) {
            checkActive(work);
            Queue.offerUnsafe(queue, message);
            settle();
          },
          end() {
            checkActive(work);
            active.delete(work);
            Queue.endUnsafe(queue);
            settle();
          },
        };
        active.add(work);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            active.delete(work);
          }),
        );
        return yield* Effect.never;
      }),
    );
  const source = createProgram<Model, Message>({
    initial: definition.initial,
    runtime,
    runStream: runProgramStream,
    onDefect: report,
    inspect: (event) => events.push(event),
    subscriptions: definition.subscriptions
      ? (model) =>
          definition.subscriptions!(model).mapStreams((_stream, key) =>
            feed(copyKey(key), 'subscription'),
          )
      : undefined,
    update(model, message) {
      const next = definition.update(model, message);
      return {
        model: next.model,
        ...(next.cancel ? { cancel: next.cancel } : {}),
        ...(next.commands
          ? {
              commands: next.commands.map(({ key, policy, stream }) =>
                stream
                  ? { key, policy, stream: feed(copyKey(key), 'stream') }
                  : { key, policy, effect: request(copyKey(key)) },
              ),
            }
          : {}),
      };
    },
  });
  let mounted: Mounted | undefined;
  let closed = false;
  const waiting = new Set<() => void>();
  const waitFor = (matches: (model: Model) => boolean) =>
    Effect.callback<Model, Error>((resume) => {
      const stop = () =>
        resume(Effect.fail(new Error('TestHost closed before the expected model')));
      if (closed) return stop();
      let unsubscribe = () => {};
      const cleanup = () => {
        waiting.delete(stop);
        unsubscribe();
      };
      const check = (model: Model) => {
        try {
          if (!matches(model)) return;
          cleanup();
          resume(Effect.succeed(model));
        } catch (error) {
          cleanup();
          resume(Effect.die(error));
        }
      };
      waiting.add(stop);
      unsubscribe = source.subscribe(check);
      check(source.model());
      return Effect.sync(cleanup);
    });
  const send = (message: Message) => {
    source.send(message);
    settle();
  };
  const dispose = () => {
    closed = true;
    for (const stop of waiting) stop();
    waiting.clear();
    mounted?.dispose();
    source.dispose();
  };
  try {
    settle();
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    model: source.model,
    subscribe: source.subscribe,
    awaitIdle: source.awaitIdle,
    waitFor,
    send,
    pending: (key) => [...active].filter((work) => key === undefined || equalKeys(key, work.key)),
    events: () => events.slice(),
    settle,
    mount(parent, view) {
      if (closed || mounted) throw new Error('TestHost requires an open, unmounted host');
      mounted = mountViewWithSettlement(
        parent,
        view,
        source,
        { send, onError: report },
        new Settlement(runtime),
      );
      settle();
    },
    dispose,
    close: () =>
      Effect.gen(function* () {
        dispose();
        if (mounted) yield* mounted.close();
        yield* source.close();
        settle();
      }),
  };
}
