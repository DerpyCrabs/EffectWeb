// @vitest-environment happy-dom
import { Context, Deferred, Effect, Fiber, Stream, Queue } from 'effect';
import { expect, it } from 'vitest';
import { byKey, component, program, view, type ProgramEvent } from './index.js';
import { renderView } from './testing.js';

it('keeps keyed feeds outside command admission, and filters queued messages after removal', async () => {
  const events: ProgramEvent<number, number>[] = [];
  const source = program({
    initial: 0,
    subscriptions: (model) =>
      byKey(model === 0 ? [{ key: ['chat', 1], stream: Stream.make(1, 2) }] : []),
    update: (model, n: number) => ({ model: model + n }),
    inspect: (event) => events.push(event),
  });
  expect(source.model()).toBe(1);
  expect(events.filter((e) => e.type === 'message')).toHaveLength(1);
  await Effect.runPromise(source.close());
});

it('does not restart a finite stream until its key leaves, including after a rejected duplicate', async () => {
  let starts = 0;
  const item = () => ({ key: ['item', 1], stream: Stream.fromEffect(Effect.sync(() => ++starts)) });
  const source = program({
    initial: 0,
    subscriptions: (model) => byKey(model < 0 ? [] : model === 9 ? [item(), item()] : [item()]),
    update: (_model, n: number) => ({ model: n }),
  });
  expect(source.model()).toBe(1);
  expect(() => source.send(9)).toThrow('Duplicate subscription key');
  expect(source.model()).toBe(1);
  source.send(5);
  expect(starts).toBe(1);
  source.send(-1);
  source.send(0);
  expect(source.model()).toBe(2);
  await Effect.runPromise(source.close());
});

it('joins old cleanup before switching, skips obsolete keys and lets commands share a key', async () => {
  const started: number[] = [];
  const gate = Deferred.makeUnsafe<void>();
  const ready = Deferred.makeUnsafe<void>();
  const closing = Deferred.makeUnsafe<void>();
  let released = 0;
  const source = program({
    initial: 1,
    subscriptions: (room) =>
      byKey([
        {
          key: ['room', room],
          stream: Stream.fromEffect(
            Effect.gen(function* () {
              started.push(room);
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  yield* Deferred.await(room === 1 ? gate : closing);
                  released++;
                }),
              );
              if (room === 3) yield* Deferred.succeed(ready, undefined);
              return yield* Effect.never;
            }),
          ),
        },
      ]),
    update: (_model, room: number) => ({
      model: room,
      commands: [{ key: ['room', room], policy: 'replace', effect: Effect.void }],
    }),
  });
  source.send(1);
  await Effect.runPromise(source.awaitIdle());
  source.send(2);
  source.send(3);
  expect(started).toEqual([1]);
  await Effect.runPromise(Deferred.succeed(gate, undefined));
  await Effect.runPromise(Deferred.await(ready));
  expect(started).toEqual([1, 3]);
  expect(released).toBe(1);
  const fiber = Effect.runFork(source.close());
  expect(fiber.pollUnsafe()).toBeUndefined();
  await Effect.runPromise(Deferred.succeed(closing, undefined));
  await Effect.runPromise(Fiber.join(fiber));
  expect(released).toBe(2);
});

it('uses component props and provided services and releases the subscription on unmount', async () => {
  class Prefix extends Context.Service<Prefix, string>()('Prefix') {}
  const released: string[] = [];
  const context = Context.make(Prefix, 'chat:');
  const label = (id: string) =>
    Stream.callback<string, never, Prefix>((queue) =>
      Effect.gen(function* () {
        const name = (yield* Prefix) + id;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released.push(name);
          }),
        );
        Queue.offerUnsafe(queue, name);
        return yield* Effect.never;
      }),
    );
  const Chat = component(
    {
      context,
      init: (_props: { id: string }) => ({ label: '' }),
      update: (model, label: string) => ({ model: { ...model, label } }),
      subscriptions: ({ props }) => byKey([{ key: props.id, stream: label(props.id) }]),
    },
    view((model) => model.label),
  );
  const root = document.createElement('main');
  const app = renderView(root, Chat, { id: 'a' });
  expect(root.textContent).toBe('chat:a');
  expect(released).toEqual([]);
  app.update({ id: 'b' });
  expect(root.textContent).toBe('chat:b');
  expect(released).toEqual(['chat:a']);
  await Effect.runPromise(app.close());
  expect(released).toEqual(['chat:a', 'chat:b']);
});

it('provides program services to concurrent streams and isolates a failing feed', async () => {
  class Current extends Context.Service<Current, number>()('Current') {}
  const problems: unknown[] = [];
  const source = program<number, number, Current>({
    initial: 0,
    context: Context.make(Current, 3),
    subscriptions: () =>
      byKey([
        { key: 'fault', stream: Stream.die('failed') },
        { key: 'count', stream: Stream.fromEffect(Effect.service(Current)) },
      ]),
    update: (model, amount) => ({ model: model + amount }),
    onDefect: (problem) => problems.push(problem),
  });
  expect(source.model()).toBe(3);
  source.send(2);
  expect(source.model()).toBe(5);
  expect(problems).toHaveLength(1);
  await Effect.runPromise(source.close());
});
