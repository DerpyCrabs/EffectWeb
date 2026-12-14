import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Scope from 'effect/Scope';

/**
 * Internal: an Effect `Context` plus the fiber owner that runs work with it. Public APIs take a
 * `Context` instead; `makeMount` captures one so Effects started by views get the app's services.
 */
export interface UiRuntime<R> {
  readonly context: Context.Context<R>;
  /** Execute work with a fresh resource scope and the captured application context. */
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>) => Fiber.Fiber<A, E>;
  readonly provide: <A, E>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E>;
  /** Supply services while preserving the resource owner's scope. */
  readonly provideScoped: <A, E>(
    effect: Effect.Effect<A, E, R | Scope.Scope>,
  ) => Effect.Effect<A, E, Scope.Scope>;
}
/** Run work with a fixed context, outside any Effect scope. */
export function uiRuntime<R>(context: Context.Context<R>): UiRuntime<R> {
  return createRuntime(context, Effect.runForkWith(context));
}

/** Capture the current Effect environment. The surrounding scope owns all started fibers. */
export const makeUiRuntime = <R = never>(): Effect.Effect<UiRuntime<R>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const fibers = new Set<Fiber.Fiber<unknown, unknown>>();
    let closed = false;
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        if (closed) return Effect.void;
        closed = true;
        const active = [...fibers];
        fibers.clear();
        return active.length ? Fiber.interruptAll(active) : Effect.void;
      }),
    );
    const forkWith = Effect.runForkWith(context);
    const run = <A, E>(effect: Effect.Effect<A, E, R>): Fiber.Fiber<A, E> => {
      if (closed) return forkWith(Effect.interrupt) as unknown as Fiber.Fiber<A, E>;
      const fiber = forkWith(effect);
      fibers.add(fiber);
      fiber.addObserver(() => {
        fibers.delete(fiber);
      });
      return fiber;
    };
    return createRuntime(context, run);
  });

function createRuntime<R>(
  context: Context.Context<R>,
  run: <A, E>(effect: Effect.Effect<A, E, R>) => Fiber.Fiber<A, E>,
): UiRuntime<R> {
  const provide = <A, E>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
    Effect.provideContext(effect, context);
  return {
    context,
    runFork: (effect) => run(Effect.scoped(effect)),
    provide,
    provideScoped: (effect) =>
      Effect.flatMap(Effect.scope, (scope) => provide(Scope.provide(effect, scope))),
  };
}
export const defaultUiRuntime = /* @__PURE__ */ uiRuntime(Context.empty());
