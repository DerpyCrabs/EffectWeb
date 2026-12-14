import type { Subscriptions, SubscriptionPhase } from './subscriptions.js';
import { protectSnapshot } from './snapshot.js';
import { reportError, reportSafely } from './errors.js';
import * as Cause from 'effect/Cause';
import * as Channel from 'effect/Channel';
import * as Effect from 'effect/Effect';
import type * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Stream from 'effect/Stream';
import * as Scope from 'effect/Scope';
import { KeyMap, equalKeys, copyKey } from './command-key.js';
import type { ModelFields } from './owner.js';
import * as Context from 'effect/Context';
import type { UiRuntime } from './runtime.js';

/** Supply application services while preserving the stream's fresh resource scope. */
export function provideStream<A, R>(
  stream: Stream.Stream<A, never, R | Scope.Scope>,
  context: Context.Context<R>,
) {
  return Stream.unwrap(
    Effect.map(Effect.scope, (scope) =>
      stream.pipe(Stream.provideContext(Context.add(context, Scope.Scope, scope))),
    ),
  );
}

export type Send<Message> = (message: Message) => void;
/** queue retains FIFO requests; latest-queued retains only the newest pending request. */
export type RunPolicy = 'replace' | 'drop' | 'parallel' | 'queue' | 'latest-queued';

/** Owner-scoped command identity, compared structurally. Arrays are copied on admission. */
export type RunKey = string | number | readonly (string | number)[];

/**
 * Owned Effect work returned from a transition. The Effect's success is the next message, so
 * build it with Effect's own combinators: `Effect.matchCause({ onSuccess, onFailure })` turns
 * every outcome into a message, and an Effect that succeeds with nothing (`Effect.sync(() => …)`)
 * sends none. The error channel is `never`: handle failures, or `Effect.orDie` to report them.
 * A `stream` sends each element as a message. One key owns the work and cancels it together.
 */
export type Command<Message, R = never> = { readonly key: RunKey; readonly policy: RunPolicy } & (
  | {
      readonly effect: Effect.Effect<Message | void, never, R | Scope.Scope>;
      readonly stream?: never;
      readonly action?: never;
    }
  | {
      readonly stream: Stream.Stream<Message, never, R | Scope.Scope>;
      readonly effect?: never;
      readonly action?: never;
    }
);

/** Internal settlement hooks an owner attaches to its commands. */
type CommandHooks = {
  /** Completion observation; runs after finalizers. */
  readonly onSettled?: (
    exit: Exit.Exit<unknown, unknown>,
    reason?: 'Cancelled' | 'Superseded' | 'Disposed',
  ) => void;
  /** Notification for work that never started. */
  readonly onDiscard?: (reason: 'Cancelled' | 'Superseded' | 'Dropped' | 'Disposed') => void;
  /** The owner publishes typed failures itself, so only defects are reported. */
  readonly reportsDefectsOnly?: boolean;
};
/**
 * A command as the scheduler sees it. Owners also run `action`s: work with no message whose
 * failures are reported rather than handled. Internal.
 */
export type OwnedCommand<Message, R = never> = CommandHooks &
  (
    | Command<Message, R>
    | {
        readonly key: RunKey;
        readonly policy: RunPolicy;
        readonly action: Effect.Effect<void, unknown, R | Scope.Scope>;
        readonly effect?: never;
        readonly stream?: never;
      }
  );

/** Wrap a command's messages, for a component that envelopes its own messages. Internal. */
export function mapCommand<A, B, R = never>(
  command: Command<A, R>,
  map: (message: A) => B,
): Command<B, R>;
export function mapCommand<A, B, R = never>(
  command: OwnedCommand<A, R>,
  map: (message: A) => B,
): OwnedCommand<B, R>;
export function mapCommand<A, B, R = never>(
  command: OwnedCommand<A, R>,
  map: (message: A) => B,
): OwnedCommand<B, R> {
  if ('action' in command && command.action) return command as OwnedCommand<B, R>;
  return command.stream
    ? { ...command, stream: command.stream.pipe(Stream.map(map)) }
    : {
        ...command,
        effect: command.effect!.pipe(
          Effect.map((message) => (message === undefined ? undefined : map(message as A))),
        ),
      };
}
export interface Transition<Model, Message, R = never> {
  readonly model: Model;
  readonly commands?: readonly Command<Message, R>[];
  readonly cancel?: readonly RunKey[];
}
/** A transition whose commands may include owner actions. Internal. */
export interface OwnedTransition<Model, Message> {
  readonly model: Model;
  readonly commands?: readonly OwnedCommand<Message>[];
  readonly cancel?: readonly RunKey[];
}
/** An opt-in observation of an immutable publication or a change in owned work. */
export type ProgramEvent<Model, Message> = { readonly model: Model } & (
  | { readonly type: 'initial' | 'closed' }
  | { readonly type: 'message'; readonly message: Message; readonly previous: Model }
  | { readonly type: 'props'; readonly previous: Model }
  | { readonly type: 'subscription'; readonly key: RunKey; readonly phase: SubscriptionPhase }
  | {
      readonly type: 'command';
      readonly key: RunKey;
      readonly policy: RunPolicy;
      readonly phase:
        | 'started'
        | 'queued'
        | 'completed'
        | 'failed'
        | 'cancelled'
        | 'disposed'
        | 'dropped'
        | 'superseded';
    }
);
function phase<A extends string>(reason: A): Lowercase<A> {
  return reason.toLowerCase() as Lowercase<A>;
}
export interface Program<Model, Message> {
  readonly model: () => Model;
  readonly send: Send<Message>;
  readonly subscribe: (listener: (model: Model) => void) => () => void;
  readonly dispose: () => void;
  readonly close?: () => Effect.Effect<void, unknown>;
}
export interface RunningProgram<Model, Message> extends Program<Model, Message> {
  readonly close: () => Effect.Effect<void>;
  /** Resolves when the key (or every key) has no running or pending work. */
  readonly awaitIdle: (key?: RunKey) => Effect.Effect<void>;
}
/** A program with scheduler inspection, for owners and tests. Internal. */
export interface ProgramHandle<Model, Message> extends RunningProgram<Model, Message> {
  /** Wait for interrupted work and its finalizers as well as admitted work. */
  readonly awaitStopped: () => Effect.Effect<void>;
  readonly activeKeys: () => readonly RunKey[];
  /** Whether the key has running or pending work. */
  readonly isRunning: (key: RunKey) => boolean;
  /** Internal fast path for owners publishing an already-protected snapshot without commands. */
  readonly publishModel: (next: Model) => boolean;
}

export function runProgramStream<Message>(
  stream: Stream.Stream<Message, never, Scope.Scope>,
  onMessage: (message: Message) => void,
): Effect.Effect<void, never, Scope.Scope> {
  return Channel.runForEach(stream.channel, (chunk) =>
    Effect.sync(() => {
      for (let i = 0; i < chunk.length; i++) onMessage(chunk[i]!);
    }),
  );
}

/**
 * A reducer with owned commands. `context` supplies the services its commands require; scope a
 * program in an Effect with `Effect.acquireRelease(Effect.sync(() => program(…)), (p) => p.close())`.
 */
export function program<State, Message, R = never>(
  options: {
    initial: State;
    // The model comes from `initial` alone; a result field holds every outcome.
    update: (
      model: ModelFields<NoInfer<State>>,
      message: Message,
    ) => Transition<ModelFields<NoInfer<State>>, Message, NoInfer<R>>;
    subscriptions?: (
      model: ModelFields<NoInfer<State>>,
    ) => Subscriptions<NoInfer<Message>, NoInfer<R>>;
    inspect?: (event: ProgramEvent<ModelFields<NoInfer<State>>, Message>) => void;
    onDefect?: (cause: unknown) => void;
  } & ([R] extends [never]
    ? { readonly context?: Context.Context<never> }
    : { readonly context: Context.Context<R> }),
): RunningProgram<ModelFields<State>, Message> {
  type Model = ModelFields<State>;
  if (!options.context)
    return createProgram({
      ...(options as Parameters<typeof createProgram<Model, Message>>[0]),
      runStream: runProgramStream,
    });
  const context = options.context as Context.Context<R>;
  const provide = (command: Command<Message, R>) => provideCommand(command, context);
  return createProgram<Model, Message>({
    initial: options.initial as Model,
    inspect: options.inspect,
    subscriptions: options.subscriptions
      ? (model) =>
          options.subscriptions!(model).mapStreams((stream) => provideStream(stream, context))
      : undefined,
    onDefect: options.onDefect,
    update: (model, message) => provideTransition(provide, options.update(model, message)),
    runStream: runProgramStream,
  });
}

/** A command whose Effect or Stream runs with `context`. Internal. */
export function provideCommand<Message, R>(
  command: Command<Message, R>,
  context: Context.Context<R>,
): Command<Message>;
export function provideCommand<Message, R>(
  command: OwnedCommand<Message, R>,
  context: Context.Context<R>,
): OwnedCommand<Message>;
export function provideCommand<Message, R>(
  command: OwnedCommand<Message, R>,
  context: Context.Context<R>,
): OwnedCommand<Message> {
  if (command.stream) return { ...command, stream: provideStream(command.stream, context) };
  if ('action' in command && command.action)
    return { ...command, action: Effect.provideContext(Effect.scoped(command.action), context) };
  return { ...command, effect: Effect.provideContext(Effect.scoped(command.effect!), context) };
}

/** Supply a transition's commands with services. */
function provideTransition<Model, Message, R>(
  provide: (command: Command<Message, R>) => Command<Message>,
  next: Transition<Model, Message, R>,
): Transition<Model, Message> {
  return {
    model: next.model,
    ...(next.cancel ? { cancel: next.cancel } : {}),
    ...(next.commands ? { commands: next.commands.map(provide) } : {}),
  };
}

/** The program scheduler. `runtime` forks command fibers in a mount's or owner's scope. Internal. */
const noMessage = Symbol('no message');
export function createProgram<Model, Message>(options: {
  initial: Model;
  subscriptions?: ((model: Model) => Subscriptions<Message>) | undefined;
  inspect?: ((event: ProgramEvent<Model, Message>) => void) | undefined;
  update: (model: Model, message: Message) => OwnedTransition<Model, Message>;
  onDefect?: ((cause: unknown) => void) | undefined;
  runtime?: Pick<UiRuntime<never>, 'runFork'> | undefined;
  runStream?: (
    stream: Stream.Stream<Message, never, Scope.Scope>,
    onMessage: (message: Message) => void,
  ) => Effect.Effect<void, never, Scope.Scope>;
}): ProgramHandle<Model, Message> {
  const waiters = new Set<{ key: RunKey | undefined; done: () => void }>();
  const isIdle = (key?: RunKey) =>
    disposed || (!draining && (key !== undefined ? !running.has(key) : running.size === 0));
  const notify = () => {
    notifyStopped();
    for (const waiter of waiters) {
      if (isIdle(waiter.key)) {
        waiters.delete(waiter);
        waiter.done();
      }
    }
  };
  // A program publishes one immutable value. It needs no reactive dependency graph;
  // Effect still owns all command fibers, streams, and cancellation below.
  let current = protectSnapshot(options.initial) as Model;
  const report = (cause: unknown) => reportSafely(options.onDefect ?? reportError, cause);
  const inspect = options.inspect
    ? (event: ProgramEvent<Model, Message>) => {
        try {
          options.inspect!(event);
        } catch (error) {
          report(error);
        }
      }
    : undefined;
  const commandEvent = inspect
    ? (
        command: OwnedCommand<Message>,
        phase: Extract<ProgramEvent<Model, Message>, { type: 'command' }>['phase'],
      ) =>
        inspect({
          type: 'command',
          model: current,
          key: command.key,
          policy: command.policy,
          phase,
        })
    : undefined;
  const listeners = new Set<(model: Model) => void>();
  type Running = {
    fiber?: Fiber.Fiber<unknown, unknown>;
    command?: OwnedCommand<Message>;
    reason?: 'Cancelled' | 'Superseded' | 'Disposed';
  };
  type Group = { active: Set<Running>; pending: OwnedCommand<Message>[] };
  const running = new KeyMap<Group>();
  const live = new Set<Running>();
  const stopped = new Set<() => void>();
  const busy = () => live.size || running.size || draining || subscriptions?.busy();
  const notifyStopped = () => {
    if (!stopped.size || busy()) return;
    const completed = [...stopped];
    stopped.clear();
    for (const done of completed) done();
  };
  const awaitStopped = (): Effect.Effect<void> =>
    Effect.callback((resume) => {
      if (!busy()) return resume(Effect.void);
      const done = () => resume(Effect.void);
      stopped.add(done);
      return Effect.sync(() => {
        stopped.delete(done);
      });
    });
  let disposed = false;
  let draining = false;
  let queueHead = 0;
  const queue: Array<{
    message: Message;
    key: RunKey | undefined;
    valid: (() => boolean) | undefined;
  }> = [];
  const resetQueue = () => {
    queue.length = 0;
    queueHead = 0;
  };
  const enqueue = (message: Message, key?: RunKey, valid?: () => boolean) => {
    if (disposed) return;
    if (!draining && queueHead === queue.length && !deferred.length) {
      if (valid && !valid()) return;
      draining = true;
      try {
        step(message);
        if (queueHead < queue.length || deferred.length) drainLoop();
      } catch (error) {
        abortDrain();
        throw error;
      } finally {
        draining = false;
        if (stopped.size || waiters.size) notify();
      }
      return;
    }
    queue.push({ message, key, valid });
    drain();
  };
  const initial = options.subscriptions?.(current);
  const subscriptions = initial?.create<Message>(
    options.runtime,
    (message, valid) => enqueue(message, undefined, valid),
    report,
    notifyStopped,
    inspect
      ? (key, phase) => inspect({ type: 'subscription', model: current, key, phase })
      : undefined,
  );
  const deferred: Array<{ key: RunKey; group: Group }> = [];
  const discard = (
    command: OwnedCommand<Message>,
    reason: 'Cancelled' | 'Superseded' | 'Dropped' | 'Disposed',
  ) => {
    commandEvent?.(command, phase(reason));
    if (command.onDiscard) {
      try {
        command.onDiscard(reason);
      } catch (error) {
        report(error);
      }
    }
  };
  const cancel = (key: RunKey, reason: 'Cancelled' | 'Superseded' | 'Disposed' = 'Cancelled') => {
    // A synchronous Effect can enqueue completion behind a reset/replacement message.
    // Its fiber is already done, but cancellation still owns that unpublished completion.
    for (let index = queue.length - 1; index >= queueHead; index--)
      if (queue[index]!.key !== undefined && equalKeys(queue[index]!.key!, key))
        queue.splice(index, 1);
    const previous = running.get(key);
    running.delete(key);
    if (previous) {
      const pending = previous.pending.splice(0);
      for (const command of pending) discard(command, reason);
      for (const task of previous.active) {
        task.reason = reason;
        if (task.fiber) Effect.runFork(Fiber.interrupt(task.fiber));
        else if (task.command && !live.has(task)) discard(task.command, reason);
      }
      previous.active.clear();
    }
  };
  const ready: Array<{ command: OwnedCommand<Message>; group: Group; task: Running }> = [];
  let launching = false;
  const launch = (command: OwnedCommand<Message>, group: Group, task: Running) => {
    ready.push({ command, group, task });
    if (launching) return;
    launching = true;
    try {
      while (ready.length) {
        const next = ready.shift()!;
        start(next.command, next.group, next.task);
      }
    } finally {
      launching = false;
    }
  };
  const start = (command: OwnedCommand<Message>, group: Group, task: Running) => {
    const valid = () => !disposed && running.get(command.key) === group && group.active.has(task);
    if (!valid()) return;
    const effect: Effect.Effect<unknown, unknown, Scope.Scope> =
      command.stream && options.runStream
        ? options
            .runStream(command.stream, (message) => {
              if (valid()) enqueue(message, command.key);
            })
            .pipe(Effect.as(noMessage))
        : command.action
          ? command.action.pipe(Effect.as(noMessage))
          : // A command that succeeds with nothing sends no message.
            command.effect!;
    if (commandEvent) {
      commandEvent(command, 'started');
      if (!valid()) return;
    }
    live.add(task);
    const fiber = options.runtime
      ? options.runtime.runFork(effect)
      : Effect.runFork(Effect.scoped(effect));
    task.fiber = fiber;
    const reported = (cause: Cause.Cause<unknown>) =>
      !command.reportsDefectsOnly || !Cause.hasFails(cause) || Cause.hasDies(cause);
    fiber.addObserver((exit) => {
      live.delete(task);
      commandEvent?.(
        command,
        task.reason ? phase(task.reason) : exit._tag === 'Success' ? 'completed' : 'failed',
      );
      if (!valid()) {
        if (exit._tag === 'Failure' && !Cause.hasInterruptsOnly(exit.cause) && reported(exit.cause))
          report(exit.cause);
        notifyStopped();
        command.onSettled?.(exit, task.reason);
        return;
      }
      group.active.delete(task);
      if (!group.active.size && !group.pending.length) running.delete(command.key);
      if (exit._tag === 'Success') {
        if (exit.value !== undefined && exit.value !== noMessage) {
          // The reducer runs inside this fiber's observer, where a throw has no caller to
          // reach. Report it like any other failure of this command.
          try {
            enqueue(exit.value as Message, command.key);
          } catch (error) {
            report(error);
          }
        }
      } else if (reported(exit.cause)) report(exit.cause);
      if (!disposed && running.get(command.key) === group && !group.active.size) {
        // Process earlier reducer messages and completion subscribers before choosing the
        // next write, so cancellation and latest-queued still apply to all pending work.
        if (draining) deferred.push({ key: command.key, group });
        else advance(command.key, group);
      }
      notify();
      command.onSettled?.(exit, task.reason);
    });
    if (!valid()) Effect.runFork(Fiber.interrupt(fiber));
  };
  const advance = (key: RunKey, group: Group) => {
    if (disposed || running.get(key) !== group || group.active.size) return;
    const next = group.pending.shift();
    if (!next) return;
    const task: Running = { command: next };
    group.active.add(task);
    launch(next, group, task);
  };
  const step = (message: Message) => {
    const previous = current;
    const transition = options.update(current as Model, message);
    const next = protectSnapshot(transition.model) as Model;
    const sync = subscriptions?.prepare(options.subscriptions!(next).items);
    const cancellations = transition.cancel;
    if (cancellations) for (const key of cancellations) cancel(key);
    if (!Object.is(current, next)) {
      current = next;
      for (const listener of listeners) listener(current as Model);
    }
    inspect?.({ type: 'message', previous, message, model: current });
    sync?.();
    const commands = transition.commands;
    if (!commands) return;
    const starts: Array<() => void> = [];
    // Admit the entire transition before launching Effects, so a later replacement can
    // supersede earlier work in the same transaction without executing it.
    for (const original of commands) {
      const command = { ...original, key: copyKey(original.key) };
      if (disposed) {
        discard(command, 'Disposed');
        continue;
      }
      const policy = command.policy;
      let group = running.get(command.key);
      if (policy === 'drop' && group) {
        discard(command, 'Dropped');
        continue;
      }
      if (policy === 'replace') {
        cancel(command.key, 'Superseded');
        group = undefined;
      }
      if (group && (policy === 'queue' || policy === 'latest-queued')) {
        if (policy === 'latest-queued')
          for (const pending of group.pending.splice(0)) discard(pending, 'Superseded');
        group.pending.push(command);
        commandEvent?.(command, 'queued');
        continue;
      }
      if (!group) {
        group = { active: new Set(), pending: [] };
        running.set(command.key, group);
      }
      const task: Running = { command };
      group.active.add(task);
      const admitted = group;
      starts.push(() => launch(command, admitted, task));
    }
    for (const startCommand of starts) startCommand();
  };
  const drainLoop = () => {
    while ((queueHead < queue.length || deferred.length) && !disposed) {
      if (queueHead >= queue.length) {
        resetQueue();
        const next = deferred.shift()!;
        advance(next.key, next.group);
        continue;
      }
      const { message, valid } = queue[queueHead++]!;
      if (queueHead === queue.length) resetQueue();
      if (valid && !valid()) continue;
      step(message);
    }
    if (queueHead > 0) resetQueue();
  };
  const abortDrain = () => {
    // A failed reducer must not leave deferred work keeping awaitIdle pending.
    for (const { key, group } of deferred) if (running.get(key) === group) cancel(key);
    deferred.length = 0;
    resetQueue();
  };
  const drain = (initialize?: Subscriptions<Message>) => {
    if (draining) return;
    draining = true;
    try {
      if (initialize) subscriptions!.prepare(initialize.items)();
      drainLoop();
    } catch (error) {
      abortDrain();
      throw error;
    } finally {
      draining = false;
      if (stopped.size || waiters.size) notify();
    }
  };
  const publishModel = (next: Model): boolean => {
    if (disposed) return true;
    if (draining || queueHead < queue.length || deferred.length || subscriptions || inspect)
      return false;
    draining = true;
    try {
      if (!Object.is(current, next)) {
        current = next;
        for (const listener of listeners) listener(current as Model);
      }
      if (queueHead < queue.length || deferred.length) drainLoop();
    } catch (error) {
      abortDrain();
      throw error;
    } finally {
      draining = false;
      if (stopped.size || waiters.size) notify();
    }
    return true;
  };
  const send: Send<Message> = (message) => enqueue(message);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    resetQueue();
    deferred.length = 0;
    subscriptions?.dispose();
    for (const key of running.keys()) cancel(key, 'Disposed');
    inspect?.({ type: 'closed', model: current });
    listeners.clear();
    notify();
  };
  inspect?.({ type: 'initial', model: current });
  if (initial) {
    try {
      drain(initial);
    } catch (error) {
      dispose();
      throw error;
    }
  }
  return {
    awaitStopped,
    publishModel,
    close: () =>
      Effect.suspend(() => {
        dispose();
        return awaitStopped();
      }),
    model: () => current as Model,
    activeKeys: () => [...running.keys()],
    isRunning: (key) => running.has(key),
    awaitIdle: (key) =>
      Effect.callback((resume) => {
        if (isIdle(key)) return resume(Effect.void);
        const waiter = { key, done: () => resume(Effect.void) };
        waiters.add(waiter);
        return Effect.sync(() => {
          waiters.delete(waiter);
        });
      }),
    send,
    subscribe(listener) {
      if (disposed) return () => {};
      const receive = (model: Model) => {
        try {
          listener(model);
        } catch (error) {
          report(error);
        }
      };
      listeners.add(receive);
      return () => {
        listeners.delete(receive);
      };
    },
    dispose,
  };
}
