// @vitest-environment happy-dom
import { Effect, Fiber, Schema, Stream } from 'effect';
import { expect, it } from 'vitest';
import { messages } from './advanced.js';
import { type TestProgram, checkStory, testHost } from './testing.js';
import { byKey, view } from './index.js';

const Msg = messages({ Load: {}, Receive: { value: Schema.String }, Stop: {} });
type Msg = typeof Msg.Type;
const inbox: TestProgram<string, Msg> = {
  initial: '',
  subscriptions: (model) =>
    byKey(model === 'stop' ? [] : [{ key: ['chat', 1], stream: Stream.die('real feed') }]),
  update: (model, message) => {
    switch (message._tag) {
      case 'Load':
        return {
          model: 'pending',
          commands: [{ key: 'read', policy: 'replace', effect: Effect.die('real request') }],
        };
      case 'Receive':
        return { model: message.value };
      case 'Stop':
        return { model: 'stop', cancel: ['read'] };
    }
  },
};

it('derives checked constructors, matching and decoding from the same schema', () => {
  const receive = Msg.create.Receive({ value: 'text' });
  expect(Schema.decodeUnknownSync(Msg)(receive)).toEqual(receive);
  expect(Msg.match(receive, { Receive: (m) => m.value, Stop: () => '', Load: () => '' })).toBe(
    'text',
  );
  expect(() => Msg.create.Receive({ value: 1 as unknown as string })).toThrow();
  expect(Msg.create.Load()).toEqual({ _tag: 'Load' });
});

it('mounts a DOM view, settles held requests independently and rejects stale handles', async () => {
  const host = testHost(inbox);
  const root = document.createElement('main');
  host.mount(
    root,
    view((model) => model),
  );
  const feed = host.pending(['chat', 1])[0];
  if (feed?.kind !== 'subscription') throw new Error('Missing subscription');
  feed.emit(Msg.create.Receive({ value: 'first' }));
  expect(root.textContent).toBe('first');
  host.send(Msg.create.Load());
  const first = host.pending('read')[0];
  host.send(Msg.create.Load());
  const second = host.pending('read')[0];
  if (first?.kind !== 'effect' || second?.kind !== 'effect') throw new Error('Missing request');
  expect(() => first.resolve()).toThrow('no longer pending');
  second.resolve(Msg.create.Receive({ value: 'second' }));
  expect(root.textContent).toBe('second');
  await Effect.runPromise(host.awaitIdle('read'));
  expect(host.pending()).toEqual([feed]);
  host.send(Msg.create.Stop());
  expect(host.pending()).toEqual([]);
  expect(() => feed.emit(Msg.create.Stop())).toThrow('no longer pending');
  expect(host.events().map((event) => event.type)).toContain('subscription');
  await Effect.runPromise(host.close());
  expect(root.textContent).toBe('');
});

it('admits queued stream commands in order, even when they share the key of a subscription', async () => {
  const host = testHost({
    initial: 0,
    subscriptions: () => byKey([{ key: 'feed', stream: Stream.die('live') }]),
    update: (model, message: number) =>
      message
        ? { model: model + message }
        : {
            model,
            commands: [
              { key: 'feed', policy: 'queue', stream: Stream.die('live') },
              { key: 'feed', policy: 'queue', effect: Effect.die('live') },
            ],
          },
  });
  host.send(0);
  const stream = host.pending().find((work) => work.kind === 'stream');
  if (stream?.kind !== 'stream') throw new Error('Missing stream');
  stream.emit(2);
  stream.emit(3);
  stream.end();
  const next = host.pending().find((work) => work.kind === 'effect');
  if (next?.kind !== 'effect') throw new Error('Missing effect');
  next.resolve(4);
  expect(host.model()).toBe(9);
  await Effect.runPromise(host.close());
  expect(host.pending()).toHaveLength(0);
});

it('shrinks a sequence that loses a draft and replays the same failure', async () => {
  const Draft = messages({ Edit: {}, Restore: {}, Noise: {} });
  const definition = {
    initial: 'empty',
    update: (model: string, message: typeof Draft.Type) => ({
      model:
        message._tag === 'Edit'
          ? 'draft'
          : message._tag === 'Restore' && model === 'draft'
            ? 'lost'
            : model,
    }),
  };
  const story = { steps: Draft, invariant: (model: string) => model !== 'lost' };
  const result = await Effect.runPromise(
    checkStory(definition, story, { seed: 42, runs: 100, size: 20 }),
  );
  if (result._tag !== 'Falsified') throw new Error(result._tag);
  expect(result.shrunkInput.map((m) => m._tag)).toEqual(['Edit', 'Restore']);
  expect(result.shrinks).toBeGreaterThan(0);
  const again = await Effect.runPromise(checkStory(definition, story, { replay: result.replay }));
  expect(again).toMatchObject({ _tag: 'Falsified', shrunkInput: result.shrunkInput });
});

it('generates settlements separately from actions', async () => {
  const result = await Effect.runPromise(
    checkStory(
      inbox,
      {
        steps: Schema.Literals(['load', 'resolve']),
        drive(host, step) {
          if (step === 'load') host.send(Msg.create.Load());
          else {
            const request = host.pending('read')[0];
            if (request?.kind === 'effect')
              request.resolve(Msg.create.Receive({ value: 'delivered' }));
          }
        },
        invariant: (model) => model !== 'delivered',
      },
      { seed: 7, size: 10 },
    ),
  );
  expect(result).toMatchObject({ _tag: 'Falsified', shrunkInput: ['load', 'resolve'] });
});

it('surfaces a reducer defect during completion and cleans up interrupted work', async () => {
  const host = testHost({
    initial: 0,
    update: (model, message: number) => {
      if (message > 0) throw new Error('bad response');
      return { model, commands: [{ key: 'request', policy: 'parallel', effect: Effect.never }] };
    },
  });
  host.send(0);
  host.send(0);
  const first = host.pending()[0];
  if (first?.kind !== 'effect') throw new Error('Missing effect');
  expect(() => first.resolve(1)).toThrow(AggregateError);
  expect(host.pending()).toHaveLength(1);
  await Effect.runPromise(host.close());
  expect(host.pending()).toHaveLength(0);
});

it('waits for the initial or a future model independently of live work and stops on close', async () => {
  const host = testHost(inbox);
  expect(await Effect.runPromise(host.waitFor((model) => model === ''))).toBe('');
  const pending = Effect.runFork(host.waitFor((model) => model === 'pending'));
  const stopped = Effect.runFork(Effect.flip(host.waitFor(() => false)));
  const cancelled = Effect.runFork(host.waitFor(() => false));
  await Effect.runPromise(Fiber.interrupt(cancelled));
  host.send(Msg.create.Load());
  expect(await Effect.runPromise(Fiber.join(pending))).toBe('pending');
  expect(host.pending()).toHaveLength(2);
  await Effect.runPromise(host.close());
  expect((await Effect.runPromise(Fiber.join(stopped))).message).toContain('closed');
});
