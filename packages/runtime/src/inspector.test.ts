// @vitest-environment happy-dom
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { program } from './index.js';
import { createInspector } from './profiling.js';

it('inspects work and changes without sending messages or repeating side effects', async () => {
  let writes = 0;
  let reads = 0;
  const initial = {
    count: 0,
    get hidden() {
      reads++;
      return 'secret';
    },
  };
  const log = createInspector<typeof initial, string>();
  const root = document.createElement('aside');
  const unmount = log.mount(root);
  const app = program({
    initial,
    inspect: log.inspect,
    update: (model, message: string) => ({
      model: {
        count: model.count + 1,
        get hidden() {
          reads++;
          return 'secret';
        },
      },
      commands: [
        {
          key: ['save', message],
          policy: 'drop',
          effect: Effect.sync(() => {
            writes++;
          }),
        },
      ],
    }),
  });
  const panel = root.firstElementChild!.shadowRoot!;
  const click = (label: string) =>
    [...panel.querySelectorAll('button')].find((button) => button.textContent === label)!.click();
  app.send('<script>bad()</script>');
  expect(log.entries().map(({ event }) => ('phase' in event ? event.phase : event.type))).toEqual([
    'initial',
    'message',
    'started',
    'completed',
  ]);
  click('Previous');
  click('Previous');
  expect(log.selected()?.changed).toContain('count');
  expect(panel.querySelector('pre')!.textContent).toContain('<script>');
  expect(panel.querySelector('script')).toBeNull();
  app.send('again');
  expect(log.selected()?.event.model.count).toBe(1);
  expect(panel.querySelector('output')!.textContent).toContain('Paused');
  click('Next');
  expect(log.selected()?.event.type).toBe('command');
  click('Live');
  expect(log.selected()?.event.model.count).toBe(2);
  expect(app.model().count).toBe(2);
  expect(writes).toBe(2);
  expect(reads).toBe(0);
  click('Clear');
  expect(log.entries()).toHaveLength(0);
  expect(panel.querySelectorAll('option')).toHaveLength(0);
  unmount();
  expect(root.children).toHaveLength(0);
  await Effect.runPromise(app.close());
  expect(log.selected()?.event.type).toBe('closed');
});

it('bounds retention, follows eviction while paused and distinguishes removal from undefined', () => {
  const log = createInspector<object, string>({ limit: 2 });
  const initial = { x: undefined };
  log.inspect({ type: 'initial', model: initial });
  log.seek(1);
  log.inspect({ type: 'message', previous: initial, message: 'remove', model: {} });
  log.inspect({ type: 'closed', model: {} });
  expect(log.entries().map((e) => e.id)).toEqual([2, 3]);
  expect(log.selected()?.changed).toEqual(['x']);
  expect(() => log.seek(1)).toThrow(RangeError);
  log.resume();
  expect(log.selected()?.id).toBe(3);
  expect(() => createInspector({ limit: 0 })).toThrow(RangeError);
});

it('allows a diagnostic observer to fail or close the program without leaking work', async () => {
  let ran = false;
  const problems: unknown[] = [];
  const app = program<number, number>({
    initial: 0,
    onDefect: (problem) => problems.push(problem),
    inspect: (event) => {
      if (event.type === 'message') throw new Error('observer failed');
      if (event.type === 'command' && event.phase === 'started') app.dispose();
    },
    update: (model, message) => ({
      model: model + message,
      commands: [
        {
          policy: 'replace',
          key: 'write',
          effect: Effect.sync(() => {
            ran = true;
          }),
        },
      ],
    }),
  });
  app.send(1);
  await Effect.runPromise(app.close());
  expect(app.model()).toBe(1);
  expect(problems).toHaveLength(1);
  expect(ran).toBe(false);
});
