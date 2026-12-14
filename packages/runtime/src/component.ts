import { equalIdentity } from './command-key.js';
import { ownerDocument } from './dom-document.js';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import type { View } from './dom.js';
import { compiled, Scope as RenderScope, viewRegion } from './dom.js';
import type { Subscriptions } from './subscriptions.js';
import * as Stream from 'effect/Stream';
import type { OwnedTransition, Program, ProgramEvent, Send, Transition } from './program.js';
import type { Source } from './source.js';
import {
  createProgram,
  mapCommand,
  provideCommand,
  provideStream,
  runProgramStream,
} from './program.js';
import { controllerSource, type ControllerActions, type RenderedModel } from './controller.js';
import type { ModelFields } from './owner.js';
export type { ControllerModel } from './controller.js';
import { reportSafely, type ReportError } from './errors.js';
import type * as Context from 'effect/Context';
import { defaultUiRuntime, uiRuntime, type UiRuntime } from './runtime.js';
import {
  createModelOwner,
  ownedTask,
  withOwnerDefaults,
  type ModelOwner,
  type RunWithDiscard,
  type RunPolicy,
} from './owner.js';
import type { RunKey } from './program.js';
import { patchModel } from './state.js';

/** The services a message component's commands require. Without it they run with the mount's. */
type Services<R> = [R] extends [never]
  ? { readonly context?: Context.Context<never> }
  : { readonly context: Context.Context<R> };
type Identity<Props> = { readonly identity?: (props: Props) => unknown };
// An `init` without a parameter leaves Props uninferred; default to an empty props object
// so prop-less components reject accidental bogus attributes instead of accepting `unknown`.
type Known<Props> = [Props] extends [never] ? Record<string, never> : Props;
/** The model a component renders: its own state plus the parent's props, added by the runtime. */
type Placed<Props, State> = State & { readonly props: Known<Props> };
/** `init` returns the component's own state; a `props` field there is a mistake the type names. */
type OwnState<State> = State & {
  readonly props?: 'Remove props from init: the runtime adds model.props';
};
/** The model a component publishes for the state `init` returns; result fields hold every outcome. */
type Published<State> = ModelFields<NoInfer<State>>;

/** A shallow patch of a component's own fields; `props` belongs to the runtime. */
export type FieldsPatch<State> = Partial<State> & { readonly props?: never };
/** The owner behind a fields component: its fields, plus work owned by the placement. */
export interface ComponentOwner<State extends object, R = never> extends Pick<
  ModelOwner<State, R>,
  'read' | 'edit' | 'run' | 'task' | 'cancel' | 'awaitIdle' | 'own' | 'disposed'
> {
  readonly patch: Send<FieldsPatch<State>>;
}
type FieldsMessage =
  | { readonly type: 'Fields'; readonly fields: Partial<object> }
  | { readonly type: 'Props'; readonly props: unknown };

/**
 * A component owns local state for one placement. `init` returns that state; the runtime adds
 * the parent's props as `model.props` and keeps them current. Its definition comes first and
 * its view second.
 *
 * - Fields: `component({ init }, view((model, patch) => …))`. The view's second argument
 *   patches fields. Pass `owner => view(…)` to acquire explicit state and task authority
 *   once per placement; `owner.task(key, …)` publishes its `AsyncResult` in a field.
 * - Messages: `component({ init, update, receive? }, view((model, send) => …))`. `update` is a
 *   pure transition returning the next model and commands; `receive(model, previous)` runs
 *   when the props change, with the new props already in `model.props`.
 *
 * `identity` recreates the component when the entity behind the props changes.
 */
export function component<
  Props = Record<string, never>,
  State extends object = object,
  Message = never,
  R = never,
>(
  definition: Identity<Props> & {
    readonly init: (props: Props) => OwnState<State>;
    readonly subscriptions?: (
      model: Placed<Props, Published<State>>,
    ) => Subscriptions<NoInfer<Message>, R>;
    readonly inspect?: (event: ProgramEvent<Placed<Props, Published<State>>, Message>) => void;
    // `State` comes from `init` alone: NoInfer keeps a wider `update` parameter type from widening it.
    readonly receive?: (
      model: Placed<Props, Published<State>>,
      previous: Props,
    ) => Transition<Placed<Props, Published<State>>, Message, R>;
    readonly update: (
      model: Placed<Props, Published<State>>,
      message: Message,
    ) => Transition<Placed<Props, Published<State>>, Message, R>;
  } & Services<R>,
  view: View<Placed<Props, Published<State>>, Message>,
): View<Props, never>;
export function component<Props = Record<string, never>, State extends object = object, R = never>(
  definition: Identity<Props> & {
    readonly init: (props: Props) => OwnState<State>;
    readonly update?: never;
  } & Services<R>,
  view: Pick<View<Placed<Props, Published<State>>, FieldsPatch<Published<State>>>, 'build'>,
): View<Props, never>;
export function component<Props = Record<string, never>, State extends object = object, R = never>(
  definition: Identity<Props> & {
    readonly init: (props: Props) => OwnState<State>;
    readonly update?: never;
  } & Services<R>,
  view: (
    owner: ComponentOwner<Published<State>, R>,
  ) => View<Placed<Props, Published<State>>, FieldsPatch<Published<State>>>,
): View<Props, never>;
export function component(definition: object, view: unknown): View<unknown, never> {
  const shape = definition as {
    readonly identity?: (props: unknown) => unknown;
    readonly init: (props: never) => object;
    readonly update?: unknown;
  };
  const rendered = view as View<never, never>;
  if (shape.update) return messageComponent(shape as never, rendered);
  return fieldsComponent(shape as never, rendered as never);
}

function fieldsComponent(
  definition: Identity<unknown> & {
    readonly init: (props: unknown) => object;
    readonly context?: Context.Context<unknown>;
  },
  view:
    | View<{ readonly props: unknown }, Partial<object>>
    | ((owner: ComponentOwner<object>) => View<{ readonly props: unknown }, Partial<object>>),
): View<unknown, never> {
  type Model = { props: unknown };
  const services = definition.context ? uiRuntime(definition.context) : undefined;
  const instances = new WeakMap<
    Program<Model, Partial<object>>,
    { readonly receive: (props: unknown) => void; readonly owner: ComponentOwner<object> }
  >();
  return programView<unknown, Model, Partial<object>>({
    ...(definition.identity ? { identity: definition.identity } : {}),
    create(props, ownerRuntime, report) {
      const runtime = (services ?? ownerRuntime) as UiRuntime<never>;
      const source = createProgram<Model, FieldsMessage>({
        initial: { ...definition.init(props), props },
        onDefect: report,
        runtime,
        update: (model, message) => {
          if (message.type === 'Props')
            return {
              model: Object.is(model.props, message.props)
                ? model
                : { ...model, props: message.props },
            };
          // `props` belongs to the runtime; a patch that names it changes only the other fields.
          const { props: _props, ...fields } = message.fields as Partial<Model>;
          return { model: patchModel(model, fields as Partial<Model>) };
        },
      });
      let owner: ModelOwner<object> | undefined;
      let closed = false;
      const work = () => {
        if (!owner) {
          owner = createModelOwner<object, never>({}, { runtime, onDefect: report });
          if (closed) owner.dispose();
        }
        return owner;
      };
      const patch = (fields: Partial<object>) => source.send({ type: 'Fields', fields });
      const read = () => source.model() as Record<string | number, unknown>;
      const edit = (key: string | number, change: (value: unknown) => unknown) => {
        if (closed || key === 'props') return;
        const previous = read()[key];
        const nextValue = change(previous);
        if (Object.is(previous, nextValue)) return;
        patch({ [key]: nextValue });
      };
      let task: ReturnType<typeof ownedTask> | undefined;
      const capability: ComponentOwner<object> = {
        read,
        patch,
        edit: edit as ComponentOwner<object>['edit'],
        run: (key, effect, policy) => work().run(key, effect, policy),
        task: ((key: RunKey, effect: Effect.Effect<unknown, unknown, never>, policy: RunPolicy) =>
          (task ??= ownedTask(work().run as RunWithDiscard, read, patch, () => work().disposed))(
            key,
            effect,
            policy,
          )) as unknown as ComponentOwner<object>['task'],
        cancel: (key) => owner?.cancel(key),
        awaitIdle: (key) => owner?.awaitIdle(key) ?? Effect.void,
        own: (resource) => work().own(resource),
        get disposed() {
          return closed;
        },
      };
      const placed: Program<Model, Partial<object>> = {
        model: source.model,
        subscribe: source.subscribe,
        send: patch,
        dispose: () => {
          closed = true;
          owner?.dispose();
          source.dispose();
        },
        close: () =>
          Effect.suspend(() => {
            closed = true;
            return owner ? owner.close() : Effect.void;
          }).pipe(Effect.ensuring(source.close())),
      };
      instances.set(placed, {
        receive: (props) => source.send({ type: 'Props', props }),
        owner: capability,
      });
      return placed;
    },
    receive(source, props) {
      instances.get(source)!.receive(props);
    },
    view:
      typeof view === 'function' && !('build' in view)
        ? (source: Program<Model, Partial<object>>) => view(instances.get(source)!.owner)
        : (view as View<Model, Partial<object>>),
  });
}

function messageComponent<Props, Model extends { readonly props: Props }, Message, R>(
  definition: Identity<Props> & {
    readonly init: (props: Props) => Model;
    readonly subscriptions?: (model: Model) => Subscriptions<Message, R>;
    readonly inspect?: (event: ProgramEvent<Model, Message>) => void;
    readonly receive?: (model: Model, previous: Props) => Transition<Model, Message, R>;
    readonly update: (model: Model, message: Message) => Transition<Model, Message, R>;
    readonly context?: Context.Context<R>;
  },
  view: View<Model, Message>,
): View<Props, never> {
  const services = definition.context ? uiRuntime(definition.context) : undefined;
  const inputs = new WeakMap<Program<Model, Message>, (props: Props) => void>();
  return programView<Props, Model, Message>({
    ...(definition.identity ? { identity: definition.identity } : {}),
    create(props, ownerRuntime, report) {
      const runtime = services ?? (ownerRuntime as UiRuntime<R>);
      type Envelope = { type: 'Input'; props: Props } | { type: 'Message'; message: Message };
      const wrap = (next: Transition<Model, Message, R>): OwnedTransition<Model, Envelope> => ({
        model: next.model,
        ...(next.cancel ? { cancel: next.cancel } : {}),
        ...(next.commands
          ? {
              commands: next.commands.map((command) =>
                mapCommand(
                  provideCommand(command, runtime.context),
                  (message) => ({ type: 'Message', message }) as const,
                ),
              ),
            }
          : {}),
      });
      const source = createProgram<Model, Envelope>({
        initial: { ...definition.init(props), props } as Model,
        onDefect: report,
        runtime: ownerRuntime,
        runStream: runProgramStream,
        subscriptions: definition.subscriptions
          ? (model) =>
              definition.subscriptions!(model).mapStreams((stream) =>
                Stream.map(provideStream(stream, runtime.context), (message): Envelope => ({
                  type: 'Message',
                  message,
                })),
              )
          : undefined,
        inspect: definition.inspect
          ? (event: ProgramEvent<Model, Envelope>) => {
              if (event.type !== 'message') return definition.inspect!(event);
              if (event.message.type === 'Message')
                definition.inspect!({ ...event, message: event.message.message });
              else if (event.previous !== event.model)
                definition.inspect!({
                  type: 'props',
                  previous: event.previous,
                  model: event.model,
                });
            }
          : undefined,
        update: (model, envelope) => {
          if (envelope.type === 'Message') return wrap(definition.update(model, envelope.message));
          if (Object.is(model.props, envelope.props)) return { model };
          const next = { ...model, props: envelope.props } as Model;
          return wrap(definition.receive?.(next, model.props as Props) ?? { model: next });
        },
      });
      const placed: Program<Model, Message> = {
        model: source.model,
        subscribe: source.subscribe,
        send: (message) => source.send({ type: 'Message', message }),
        dispose: source.dispose,
        close: source.close,
      };
      inputs.set(placed, (next) => source.send({ type: 'Input', props: next }));
      return placed;
    },
    receive(source, props) {
      inputs.get(source)!(props);
    },
    view,
  });
}

/**
 * What a placement releases: `dispose` on removal, `close` during awaited teardown. It does not
 * collect other resources; give those to the `modelOwner` with `owner.own(resource)`.
 */
export interface ControllerLifetime {
  readonly dispose: () => void;
  /** Awaited teardown, when the resource has one; `dispose` alone is immediate. */
  readonly close?: () => Effect.Effect<void, unknown>;
}
/**
 * A controller publishes through `source` and hands its cleanup over as `lifetime`, usually
 * the `modelOwner` it created. Everything else it returns reaches the view as `model.actions`,
 * usually methods the view calls as `model.actions.name(…)`; the lifecycle members below are
 * not actions.
 */
export type ViewController<Props, Model> = {
  readonly source: Source<Model>;
  /** New props from the parent; called after every publication that changes them. */
  readonly receive?: (props: Props) => void;
  /** Capture DOM state before the view is torn down. */
  readonly beforeDispose?: () => void;
  readonly lifetime: ControllerLifetime;
};
/** DOM ownership for this placement, captured without changing ambient browser globals. */
export interface ControllerHost {
  readonly document: Document;
}

/** Window that owns this controller placement or DOM element. */
export function viewWindow(host: ControllerHost | Element): NonNullable<Document['defaultView']> {
  const document = 'ownerDocument' in host ? host.ownerDocument : host.document;
  const window = document.defaultView;
  if (!window) throw new Error('UI requires a document with an owning Window');
  return window;
}

/**
 * A controller created from the view's props and released with the view. Use it when a view
 * needs a controller object (`modelOwner`, queries, subscriptions) rather than named messages.
 * Its non-lifecycle properties reach the view as `model.actions`, so the model stays plain data
 * (and should not also declare an `actions` field when the controller returns actions).
 * `modelOwner` calls inside `controller` inherit the mount's services and error reporter.
 * `identity` recreates the controller when the entity changes.
 */
type ControllerModelConflict<Model, Controller> = [keyof ControllerActions<Controller>] extends [
  never,
]
  ? unknown
  : 'actions' extends keyof Model
    ? {
        readonly source: 'Rename the model field actions: controllerView reserves model.actions for the controller methods it returns';
      }
    : unknown;
export function controllerView<
  Props = Record<string, never>,
  Model extends object = object,
  Controller extends object = object,
>(
  definition: Identity<Props> & {
    readonly init?: never;
    readonly update?: never;
    readonly controller: (
      props: Props,
      host: ControllerHost,
    ) => Controller &
      ViewController<Props, Model> &
      ControllerModelConflict<Model, Controller> & {
        readonly actions?: 'Return actions directly: { source, save, lifetime }; they reach the view as model.actions';
      };
  },
  view: View<RenderedModel<Model, ControllerActions<NoInfer<Controller>>>, never>,
): View<Props, never> {
  type Rendered = RenderedModel<Model, ControllerActions<Controller>>;
  const controllers = new WeakMap<Program<Rendered, never>, ViewController<Props, Model>>();
  return programView<Props, Rendered, never>({
    ...(definition.identity ? { identity: definition.identity } : {}),
    create(props, runtime, report, host) {
      const controller = withOwnerDefaults(runtime, report, () =>
        definition.controller(props, host),
      );
      const lifetime = controller.lifetime;
      const rendered = controllerSource(
        controller as unknown as { readonly source: Source<object> },
      ) as unknown as Source<Rendered>;
      const source: Program<Rendered, never> = {
        model: rendered.model,
        subscribe: rendered.subscribe,
        send: () => {},
        dispose: () => lifetime.dispose(),
        ...(lifetime.close ? { close: () => lifetime.close!() } : {}),
      };
      controllers.set(source, controller);
      return source;
    },
    receive(source, props) {
      controllers.get(source)?.receive?.(props);
    },
    beforeDispose(source) {
      controllers.get(source)?.beforeDispose?.();
    },
    view: view as View<Rendered, never>,
  });
}

/** Mount an existing program without introducing a second state owner. Internal. */
export function programView<Props, Model, Message>(definition: {
  identity?: (props: Props) => unknown;
  create: (
    props: Props,
    runtime: UiRuntime<never>,
    report: ReportError,
    host: ControllerHost,
  ) => Program<Model, Message>;
  receive: (source: Program<Model, Message>, props: Props) => void;
  /** Capture DOM state before child disposal, on unmount or identity replacement. */
  beforeDispose?: (source: Program<Model, Message>) => void;
  view: View<Model, Message> | ((source: Program<Model, Message>) => View<Model, Message>);
}): View<Props, never> {
  return identify(
    compiled<Props, never>((scope, parent, before) => {
      const initialProps = scope.value as Props;
      const source = definition.create(
        initialProps,
        scope.settlement.runtime ?? defaultUiRuntime,
        scope.report,
        { document: ownerDocument(parent) },
      );
      if (scope.disposed) {
        closeProgram(scope, source);
        return;
      }
      const child = new RenderScope(source.model(), source.send, scope.report, scope.settlement);
      let unsubscribe = () => {};
      scope.cleanups.push(
        () => closeProgram(scope, source),
        () => child.dispose(),
        () => unsubscribe(),
        () => definition.beforeDispose?.(source),
      );
      const release = source.subscribe((model) => child.publish(model));
      if (scope.disposed) {
        release();
        return;
      }
      unsubscribe = release;
      try {
        const receive = () => definition.receive(source, scope.value as Props);
        scope.jobs.push(receive);
        if (scope.value !== initialProps) receive();
        if (scope.disposed) return;
        const rendered = 'build' in definition.view ? definition.view : definition.view(source);
        if (scope.disposed) return;
        const range = rendered.build(
          child as unknown as RenderScope<Model, Message>,
          parent,
          before,
        );
        return range;
      } catch (error) {
        // Factories may acquire work before constructing their view. Release it on failure.
        scope.dispose();
        throw error;
      }
    }),
    definition.identity,
  );
}

function closeProgram<M, E>(scope: RenderScope<unknown, never>, source: Program<M, E>) {
  const finish = scope.settlement.begin();
  try {
    if (source.close) {
      Effect.runFork(source.close()).addObserver((exit) => {
        finish();
        if (exit._tag === 'Failure') reportSafely(scope.report, Cause.squash(exit.cause));
      });
    } else {
      source.dispose();
      finish();
    }
  } catch (error) {
    finish();
    throw error;
  }
}

function identify<Props>(
  definition: View<Props, never>,
  identity?: (props: Props) => unknown,
): View<Props, never> {
  if (!identity) return definition;
  return compiled((scope, parent, before) => {
    const render = viewRegion(scope, parent, before, { manual: true });
    let current: unknown;
    let active: View<Props, never> | undefined;
    const update = () => {
      const next = identity(scope.value as Props);
      if (!active || !equalIdentity(current, next)) {
        current = next;
        active = compiled(definition.build);
      }
      render(active);
    };
    scope.jobs.push(update);
    update();
  });
}
