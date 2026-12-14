// @vitest-environment happy-dom
import { Context, Effect } from 'effect';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { describe, expect, it, vi } from 'vitest';
import {
  component,
  controllerView,
  domBinding,
  domMount,
  errorBoundary,
  list,
  modelOwner,
  mount,
  observe,
  resourceError,
  view,
} from './index.js';
import { block, markup } from './dom.js';
import { jsx } from './jsx-runtime.js';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

describe('audit improvements', () => {
  it('compares tuple identities structurally in component, domBinding, and errorBoundary reset', async () => {
    let componentInits = 0;
    const Child = component(
      {
        identity: (props: { a: string; b: number; label: number }) => [props.a, props.b],
        init: () => {
          componentInits++;
          return { n: 0 };
        },
      },
      view((model) => jsx('span', { children: `${model.props.a}:${model.props.label}` })),
    );
    let bindingAcquires = 0;
    const setup = () => {
      bindingAcquires++;
      return () => {};
    };
    const Flaky = view<{ a: string; b: number; label: number; shouldThrow: boolean }>((model) => {
      if (model.shouldThrow) throw new Error('boom');
      return jsx('div', {
        use: domBinding(model.label, setup, { identity: [model.a, model.b] }),
        children: jsx(Child, model),
      });
    });
    const Safe = errorBoundary(Flaky, {
      fallback: view(() => jsx('p', { children: 'fallback' })),
      reset: (model) => [model.a, model.b],
      onError: () => {},
    });
    const owner = modelOwner({ a: 'x', b: 1, label: 0, shouldThrow: false });
    const host = document.createElement('div');
    const mounted = mount(host, Safe, owner.source);
    await flush();
    expect(componentInits).toBe(1);
    expect(bindingAcquires).toBe(1);
    owner.patch({ label: 1 });
    owner.patch({ label: 2 });
    await flush();
    expect(componentInits).toBe(1);
    expect(bindingAcquires).toBe(1);
    owner.patch({ b: 2 });
    await flush();
    expect(componentInits).toBe(2);
    expect(bindingAcquires).toBe(2);
    owner.patch({ shouldThrow: true, label: 3 });
    await flush();
    expect(host.textContent).toBe('fallback');
    // Unchanged tuple [a, b] keeps the fallback; changing b resets the boundary.
    owner.patch({ shouldThrow: false, label: 4 });
    await flush();
    expect(host.textContent).toBe('fallback');
    owner.patch({ b: 3 });
    await flush();
    expect(host.textContent).toBe('x:4');
    mounted.dispose();
    owner.dispose();
  });

  it('propagates mount context and onError into modelOwner created inside controllerView', async () => {
    class Greeter extends Context.Service<Greeter, { readonly greet: () => string }>()(
      'Audit/Greeter',
    ) {}
    const defects: unknown[] = [];
    const GreeterView = controllerView(
      {
        controller: () => {
          const owner = modelOwner({ message: '' });
          owner.run(
            'load',
            Effect.context<never>().pipe(
              Effect.flatMap((ctx) => {
                const greeter = Context.getOrUndefined(ctx, Greeter);
                return Effect.sync(() => owner.patch({ message: greeter?.greet() ?? 'missing' }));
              }),
            ),
            'drop',
          );
          owner.run('boom', Effect.fail('expected-defect'), 'drop');
          return { source: owner.source, lifetime: owner };
        },
      },
      view((model) => jsx('span', { children: model.message })),
    );
    const host = document.createElement('div');
    const mounted = mount(
      host,
      GreeterView,
      {},
      {
        context: Context.make(Greeter, { greet: () => 'hello from mount' }),
        onError: (cause) => defects.push(cause),
      },
    );
    await flush();
    expect(host.textContent).toBe('hello from mount');
    expect(defects).toHaveLength(1);
    mounted.dispose();
  });

  it('supports ComponentOwner.edit and context on fields components', async () => {
    class CounterService extends Context.Service<CounterService, { readonly step: number }>()(
      'Audit/CounterService',
    ) {}
    const Counter = component(
      { context: Context.make(CounterService, { step: 5 }), init: () => ({ count: 0 }) },
      (owner) =>
        view((model) =>
          jsx('button', {
            onClick: () =>
              owner.run(
                'inc',
                Effect.flatMap(CounterService, (svc) =>
                  Effect.sync(() => owner.edit('count', (c) => c + svc.step)),
                ),
                'queue',
              ),
            children: String(model.count),
          }),
        ),
    );
    const host = document.createElement('div');
    const mounted = mount(host, Counter, {});
    host.querySelector('button')!.click();
    await flush();
    expect(host.textContent).toBe('5');
    mounted.dispose();
  });

  it('supports inline observe(source, select, render, equals) without resubscribing', () => {
    const owner = modelOwner({ tab: 'a', other: 0 });
    let renders = 0;
    const onTabRender = vi.fn(() => {
      renders++;
    });
    const App = view(() =>
      jsx('div', {
        children: observe(
          owner.source,
          (m) => m.tab,
          (tab) => {
            // oxlint-disable-next-line effectweb/render-safety -- test render counter
            onTabRender();
            return jsx('span', { children: tab });
          },
        ),
      }),
    );
    const host = document.createElement('div');
    const mounted = mount(host, App, {});
    expect(renders).toBe(1);
    expect(host.textContent).toBe('a');
    owner.patch({ other: 1 });
    owner.patch({ other: 2 });
    expect(renders).toBe(1);
    owner.patch({ tab: 'b' });
    expect(renders).toBe(2);
    expect(host.textContent).toBe('b');
    mounted.dispose();
    owner.dispose();
  });

  it('accepts arrays directly in native use={[a, b]}', async () => {
    const log: string[] = [];
    const a = domMount(() => {
      log.push('a');
      return () => log.push('~a');
    });
    const b = domMount(() => {
      log.push('b');
      return () => log.push('~b');
    });
    const host = document.createElement('div');
    const mounted = mount(
      host,
      view<{ extra: boolean }>((m) => jsx('div', { use: [a, m.extra ? b : undefined] })),
      { extra: true },
    );
    await flush();
    expect(log).toEqual(['a', 'b']);
    mounted.dispose();
    expect(log).toEqual(['a', 'b', '~b', '~a']);
  });

  it('skips domBinding update() when data is unchanged (primitive or shallow-equal plain object)', async () => {
    const updates = vi.fn();
    const setup = () => ({ update: updates, dispose: () => {} });
    const owner = modelOwner({ stable: 42, tick: 0 });
    const host = document.createElement('div');
    const mounted = mount(
      host,
      view<{ stable: number; tick: number }>((m) =>
        jsx('div', { use: domBinding({ stable: m.stable }, setup), children: String(m.tick) }),
      ),
      owner.source,
    );
    await flush();
    for (let i = 1; i <= 10; i++) owner.patch({ tick: i });
    await flush();
    expect(updates).toHaveBeenCalledTimes(0);
    owner.patch({ stable: 43 });
    await flush();
    expect(updates).toHaveBeenCalledTimes(1);
    mounted.dispose();
    owner.dispose();
  });

  it('updates only affected rows for record and Set RowComparison hints', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: i, name: `r${i}` }));
    const owner = modelOwner<{
      rows: typeof rows;
      saving: Partial<Record<number, AsyncResult.AsyncResult<string, never>>>;
      selected: Set<number>;
    }>({ rows, saving: {}, selected: new Set() });
    let recordRenders = 0;
    let setRenders = 0;
    const idFn = (r: { id: number }) => r.id;
    const symRec = Symbol();
    const symSet = Symbol();
    const li = markup('li');
    const ul = block(['ul', null, [1]]);
    const renderRecordRow =
      (m: ReturnType<typeof owner.read>) => (r: { id: number; name: string }) => {
        // oxlint-disable-next-line effectweb/render-safety -- test render counter
        recordRenders++;
        // oxlint-disable-next-line effectweb/render-safety -- low-level markup helper in test
        return li(null, `${r.name}:${m.saving[r.id]?.waiting ? 'w' : ''}`);
      };
    const renderSetRow =
      (m: ReturnType<typeof owner.read>) => (r: { id: number; name: string }) => {
        setRenders++;
        return li(null, `${r.name}:${m.selected.has(r.id) ? 's' : ''}`);
      };
    const host = document.createElement('div');
    const mounted = mount(
      host,
      view<ReturnType<typeof owner.read>>((m) =>
        jsx('div', {
          children: [
            ul(
              (list as (...args: unknown[]) => ReturnType<typeof jsx>)(
                m.rows,
                idFn,
                renderRecordRow(m),
                [symRec, m.saving],
                false,
                ['record', 1, null],
              ),
            ),
            ul(
              (list as (...args: unknown[]) => ReturnType<typeof jsx>)(
                m.rows,
                idFn,
                renderSetRow(m),
                [symSet, m.selected],
                false,
                ['set', 1, null],
              ),
            ),
          ],
        }),
      ),
      owner.source,
    );
    recordRenders = 0;
    setRenders = 0;
    const run = owner.task(['saving', 7], Effect.succeed('done'), 'replace');
    await Effect.runPromise(run.await);
    expect(recordRenders).toBe(2); // 1 for waiting + 1 for success on row 7 only!
    expect(setRenders).toBe(0);
    owner.patch({ selected: new Set([3, 9]) });
    expect(setRenders).toBe(2); // rows 3 and 9 only!
    owner.patch({ selected: new Set([3]) });
    expect(setRenders).toBe(3); // row 9 removed only!
    mounted.dispose();
    owner.dispose();
  });

  it('formats tagged object errors in resourceError instead of [object Object]', () => {
    const withMsg = AsyncResult.fail({ _tag: 'NotFound', message: 'User not found' });
    const withTag = AsyncResult.fail({ _tag: 'OfflineError' });
    expect(resourceError(withMsg)).toBe('User not found');
    expect(resourceError(withTag)).toBe('OfflineError');
  });
});
