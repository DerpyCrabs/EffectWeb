Test helpers live in `effectweb/testing`. Use Vitest with `happy-dom` for most tests, and a real browser for focus, selection, pointer input and layout. Apply the EffectWeb Vite plugin to test files that contain JSX.

## Test `update` as data

An [`update`](/docs/components/#named-messages) function returns the next model and the commands to run. Call it and check what it returns. No DOM is needed.

## Render a view

`renderView` mounts a view with fixed input, records the messages it sends, and lets you publish new input.

```tsx check
// @vitest-environment happy-dom
import { expect, test } from 'vitest';
import { view } from 'effectweb';
import { renderView } from 'effectweb/testing';

const Counter = view<{ count: number }, { type: 'Increment' }>((model, send) => (
  <button onClick={() => send({ type: 'Increment' })}>{model.count}</button>
));

test('records a click and shows new input', () => {
  const parent = document.createElement('div');
  const rendered = renderView(parent, Counter, { count: 0 });
  try {
    parent.querySelector('button')!.click();
    expect(rendered.sent).toEqual([{ type: 'Increment' }]);

    rendered.update({ count: 1 });
    expect(parent.textContent).toBe('1');
  } finally {
    rendered.dispose();
  }
});
```

## Control when a request finishes

`controlledEffect()` creates a fake request that stays pending until you call `succeed`, `fail` or `die`. It also counts how many requests are pending and how many were cancelled. Use it instead of sleeping and hoping the request has finished.

```ts check
import { Effect } from 'effect';
import { modelOwner } from 'effectweb';
import { controlledEffect } from 'effectweb/testing';

export const loadsValue = Effect.gen(function* () {
  const owner = modelOwner({ value: '' });
  const request = controlledEffect<string, Error>();
  try {
    owner.run(
      'load',
      request.effect.pipe(Effect.tap((value) => Effect.sync(() => owner.patch({ value })))),
      'replace',
    );
    yield* Effect.yieldNow; // let the owned fiber start the request

    request.succeed('ready');
    yield* owner.awaitIdle();
    if (owner.read().value !== 'ready') throw new Error('Result was not published');
  } finally {
    owner.dispose();
  }
});
```

To test cancellation, start a second request in the same key, check that the first one was cancelled, then settle the second and check that the old result never appears.

## Wait for the right thing

- `owner.awaitIdle()` waits for an owner's work to finish.
- `close()` waits for teardown, including async finalizers.
- `program.awaitIdle(key?)` does the same for message-based programs.

Do not add fixed delays. They make tests slow without proving the work has finished.

Cases worth a browser test: deleting a row above a focused input, reordering a row that is being edited, switching a controller's entity while its request is running, and closing a scope that has async cleanup.

## Drive a program without running its commands

`testHost` uses normal key admission, cancellation and publication. It holds each admitted root command or subscription until you drive it. The model, update and subscription selector can be shared with `program`.

```ts check
import { Effect } from 'effect';
import { testHost, type TestProgram } from 'effectweb/testing';

type Msg = 'load' | 'done';
const definition: TestProgram<string, Msg> = {
  initial: 'ready',
  update: (_, message) =>
    message === 'load'
      ? {
          model: 'busy',
          commands: [{ key: 'read', policy: 'replace', effect: Effect.succeed('done' as const) }],
        }
      : { model: 'loaded' },
};

export const test = Effect.gen(function* () {
  const host = testHost(definition);
  try {
    host.send('load');
    const read = host.pending('read')[0];
    if (read?.kind !== 'effect') throw new Error('Expected a request');
    read.resolve('done');
    yield* host.waitFor((model) => model === 'loaded');
    yield* host.awaitIdle('read');
    if (host.model() !== 'loaded') throw new Error('Missing reply');
  } finally {
    yield* host.close();
  }
});
```

`waitFor(predicate)` checks the current model and later publications, even with other work pending. Closing the host fails outstanding waits. Use `Effect.timeout` for a deadline.

Use `resolve()` for a silent completion, or `emit(message)` and `end()` for streams and subscriptions. Handles belong to a specific run. Reusing an obsolete handle throws. Check `host.events()` for admission, replacement and cancellation.

`send`, `resolve`, `emit` and `end` flush runnable scheduler work. After a DOM interaction call `host.settle()` for the same flush. This leaves held requests pending and does not advance external clocks. `host.mount(parent, view)` adds a real DOM view. Effects in handlers and child components still execute, so supply test services there or test the root headlessly.

## Generate and replay sequences

`checkStory` checks the initial state and every settled step in a fresh host for each generated sequence. Supply an Effect Schema or an Effect Arbitrary. By default each step is a message. The optional `drive(host, step)` can also settle a pending command or deliver a stream element.

```ts check
import { Effect, Schema } from 'effect';
import { checkStory } from 'effectweb/testing';

const counter = {
  initial: 0,
  update: (n: number, step: 'up' | 'down') => ({
    model: step === 'up' ? n + 1 : Math.max(0, n - 1),
  }),
};
const story = {
  steps: Schema.Literals(['up', 'down']),
  maxSteps: 30,
  invariant: (n: number) => n >= 0,
};

export const check = Effect.gen(function* () {
  const result = yield* checkStory(counter, story, { seed: 42, runs: 100 });
  if (result._tag === 'Falsified') {
    console.error(result.shrunkInput, result.replay);
    return yield* checkStory(counter, story, { replay: result.replay });
  }
  return result;
});
```

The returned Effect uses `Arbitrary.checkEffect` results. Assert success in your test runner. Save the shortest failing input found as a regression case. Replay uses the same generator, story and Effect version. Keep updates, drivers and checks deterministic.
