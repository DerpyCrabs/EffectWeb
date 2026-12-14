// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { executeModule } from '../../../tests/unit/execute-module.js';
import { Effect, Exit } from 'effect';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { compile } from '../../compiler/src/compile.js';
import * as dom from './dom.js';
import { entities } from './collection.js';
import { modelOwner } from './owner.js';
import { protectSnapshot } from './snapshot.js';
import { controlledEffect } from './testing.js';

async function compiledView<M>(render: string): Promise<dom.View<M, never>> {
  const source = `import { view, list, observe } from 'effectweb'; export const App = view(${render});`;
  const exports = await executeModule(compile(source, 'regression.tsx').code, dom);
  return exports.App as dom.View<M, never>;
}

it('changes list rendering when equal captures come from different callback sites', async () => {
  const owner = modelOwner({ flip: false, rows: ['a', 'b'] });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<{ flip: boolean; rows: string[] }>(
      'm => m.flip ? list(m.rows, r => <b>{r}</b>) : list(m.rows, r => <i>{r}</i>)',
    ),
    owner.source,
  );
  expect(host.querySelectorAll('i')).toHaveLength(2);
  owner.patch({ flip: true });
  expect(host.querySelectorAll('b')).toHaveLength(2);
  expect(host.querySelectorAll('i')).toHaveLength(0);
  stop.dispose();
  owner.dispose();
});

it.each(['(row, index = 0) => <i>{row}{index}</i>', '(row, ...rest) => <i>{row}{rest[0]}</i>'])(
  'updates shifted indices for %s',
  async (render) => {
    const owner = modelOwner({ rows: ['a', 'b'] });
    const host = document.createElement('div');
    const stop = dom.mount(
      host,
      await compiledView<{ rows: string[] }>(`m => list(m.rows, ${render})`),
      owner.source,
    );
    expect(host.textContent).toBe('a0b1');
    owner.patch({ rows: ['b', 'a'] });
    expect(host.textContent).toBe('b0a1');
    stop.dispose();
    owner.dispose();
  },
);

it('publishes task outcomes only after resource finalizers finish', async () => {
  const owner = modelOwner<{ saved: AsyncResult.AsyncResult<number> }>({
    saved: AsyncResult.initial(),
  });
  const finalizer = controlledEffect<void>();
  const run = owner.task(
    'saved',
    Effect.acquireRelease(Effect.succeed(42), () => finalizer.effect),
    'drop',
  );
  expect(owner.read().saved.waiting).toBe(true);
  finalizer.succeed(undefined);
  expect(await Effect.runPromise(run.await)).toEqual(Exit.succeed(42));
  expect(owner.read().saved._tag).toBe('Success');
  expect(owner.read().saved.waiting).toBe(false);
  owner.dispose();
});

it('publishes scope finalizer defects as task failures', async () => {
  const reports: unknown[] = [];
  const owner = modelOwner<{ saved: AsyncResult.AsyncResult<number> }>(
    { saved: AsyncResult.initial() },
    { onDefect: (cause) => reports.push(cause) },
  );
  const run = owner.task(
    'saved',
    Effect.acquireRelease(Effect.succeed(42), () => Effect.die('cleanup')),
    'drop',
  );
  expect((await Effect.runPromise(run.await))._tag).toBe('Failure');
  expect(owner.read().saved._tag).toBe('Failure');
  expect(reports).toHaveLength(1);
  owner.dispose();
});

it('keeps bubbling along the dispatch path when the target removes itself', () => {
  const owner = modelOwner({ show: true });
  const host = document.createElement('div');
  const seen: string[] = [];
  const div = dom.markup('div', undefined, dom.events),
    button = dom.markup('button', undefined, dom.events);
  const stop = dom.mount(
    host,
    dom.view<{ show: boolean }>((m) =>
      div(
        { onClick: () => seen.push('parent') },
        m.show
          ? button(
              {
                onClick: () => {
                  seen.push('child');
                  owner.patch({ show: false });
                },
              },
              'remove',
            )
          : null,
      ),
    ),
    owner.source,
  );
  host.querySelector('button')!.click();
  expect(seen).toEqual(['child', 'parent']);
  stop.dispose();
  owner.dispose();
});

it.each([true, false])(
  'redispatches the same event with bubbling=%s across nested mounts',
  (bubbles) => {
    const seen: string[] = [];
    const host = document.createElement('div');
    const outer = dom.mount(
      host,
      dom.view(() =>
        dom.markup('section', undefined, dom.events)({ onClick: () => seen.push('outer') }),
      ),
      {},
    );
    const inner = dom.mount(
      host.querySelector('section')!,
      dom.view(() =>
        dom.markup('button', undefined, dom.events)({ onClick: () => seen.push('inner') }),
      ),
      {},
    );
    const event = new Event('click', { bubbles });
    const button = host.querySelector('button')!;
    button.dispatchEvent(event);
    button.dispatchEvent(event);
    expect(seen).toEqual(bubbles ? ['inner', 'outer', 'inner', 'outer'] : ['inner', 'inner']);
    inner.dispose();
    outer.dispose();
  },
);

it.each([
  'm => m.flip ? <div style={{ backgroundColor: "blue" }}>x</div> : <div style="color:red">x</div>',
  'm => m.flip ? <main><div style={{ backgroundColor: "blue" }}>{m.text}</div></main> : <main><div style="color:red">{m.text}</div></main>',
])('reconciles cloned styles when switching sites: %s', async (render) => {
  const owner = modelOwner({ flip: false, text: 'x' });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<{ flip: boolean; text: string }>(render),
    owner.source,
  );
  const element = host.querySelector('div')!;
  expect(element.style.color).toBe('red');
  owner.patch({ flip: true });
  expect(host.querySelector('div')).toBe(element);
  expect(element.style.color).toBe('');
  expect(element.style.backgroundColor).toBe('blue');
  stop.dispose();
  owner.dispose();
});

it('protects extra array properties without evaluating their accessors', () => {
  const symbol = Symbol('metadata');
  const array = Object.assign([{ nested: { n: 1 } }], { meta: { n: 1 }, [symbol]: { n: 1 } });
  // Elements are read by index; only properties beyond the indices keep the accessor guard.
  Object.defineProperty(array, 'lazy', {
    get: () => {
      throw new Error('getter evaluated');
    },
  });
  protectSnapshot(array);
  expect(Object.isFrozen(array)).toBe(true);
  expect(Object.isFrozen(array[0]!.nested)).toBe(true);
  expect(Object.isFrozen(array.meta)).toBe(true);
  expect(Object.isFrozen(array[symbol])).toBe(true);
});

it('uses current indices when an index-free list changes renderers after moving', async () => {
  const owner = modelOwner({ indexed: false, rows: ['a', 'b'] });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<{ indexed: boolean; rows: string[] }>(
      'm => m.indexed ? list(m.rows, (row, index) => <b>{row}{index}</b>) : list(m.rows, row => <i>{row}</i>)',
    ),
    owner.source,
  );
  owner.patch({ rows: ['b', 'a'] });
  expect(host.textContent).toBe('ba');
  owner.patch({ indexed: true });
  const actual = host.textContent;
  stop.dispose();
  owner.dispose();
  expect(actual).toBe('b0a1');
});

it('runs capture before nonbubbling target handlers', async () => {
  const calls: string[] = [];
  const owner = modelOwner({
    capture: () => {
      calls.push('capture');
    },
    bubble: () => {
      calls.push('target');
    },
  });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<{ capture: () => void; bubble: () => void }>(
      'm => <input onChangeCapture={m.capture} onChange={m.bubble} />',
    ),
    owner.source,
  );
  host.querySelector('input')!.dispatchEvent(new Event('change'));
  stop.dispose();
  owner.dispose();
  expect(calls).toEqual(['capture', 'target']);
});

it('honors ancestor capture cancellation before a nonbubbling target handler', async () => {
  const calls: string[] = [];
  const owner = modelOwner({
    capture: (event: Event) => {
      calls.push('capture');
      event.stopPropagation();
    },
    target: () => {
      calls.push('target');
    },
  });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<{ capture: (event: Event) => void; target: () => void }>(
      'm => <div onChangeCapture={m.capture}><input onChange={m.target} /></div>',
    ),
    owner.source,
  );
  host.querySelector('input')!.dispatchEvent(new Event('change'));
  expect(calls).toEqual(['capture']);
  stop.dispose();
  owner.dispose();
});

it('validates the field against retained keys again after replacing a collection', async () => {
  let inspections = 0;
  const a = new Proxy(
    { id: 1, code: 1 },
    {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'code') inspections++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    },
  );
  const b = { id: 2, code: 2 };
  const c = { id: 3, code: 3 };
  const initial = { rows: entities([a, b, c]), selected: 1 };
  const owner = modelOwner(initial);
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<typeof initial>(
      'm => list(m.rows, r => <b>{r.code === m.selected ? "*" : "-"}</b>)',
    ),
    owner.source,
  );
  owner.patch({ selected: 2 });
  // The field matched every key. Subsequent selections bypass unrelated rows.
  inspections = 0;
  owner.patch({ selected: 3 });
  expect(inspections).toBe(0);
  expect(host.textContent).toBe('--*');
  owner.patch({ rows: entities([a, b, { ...c, code: 1 }]) });
  owner.patch({ selected: 1 });
  expect(host.textContent).toBe('*-*');
  owner.patch({ selected: 0 });
  expect(host.textContent).toBe('---');
  stop.dispose();
  owner.dispose();
});

it('limits selection updates by field, including duplicate values and changed list identities', async () => {
  const rendered: string[] = [];
  const a = { id: 'a', group: 'a' },
    b = { id: 'b', group: 'b' },
    c = { id: 'c', group: 'c' };
  const initial = { rows: [a, b, c], selected: 'a', record: (id: string) => rendered.push(id) };
  const owner = modelOwner(initial);
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<typeof initial>(`m => {
     const record=m.record;
     return list(m.rows, r => r.id, (r,i) => {
       record(r.id);
       return <b>{i}{r.id}{r.group !== m.selected ? '-' : '+'}</b>
     })
  }`),
    owner.source,
  );
  rendered.length = 0;
  owner.patch({ selected: 'b' });
  expect(rendered).toEqual(['a', 'b']);
  const other = { id: 'c', group: 'a' };
  owner.patch({ rows: [a, b, other], selected: 'a' });
  expect(host.textContent).toBe('0a+1b-2c+');
  owner.patch({ rows: [other, b, a], selected: 'b' });
  expect(host.textContent).toBe('0c-1b+2a-');
  owner.patch({ selected: 'a' });
  expect(host.textContent).toBe('0c+1b-2a+');
  stop.dispose();
  owner.dispose();
});

it('does not read guarded accessors while checking selection changes', async () => {
  let reads = 0;
  const initial = {
    rows: [
      {
        id: 1,
        hidden: true,
        get group() {
          reads++;
          return 0;
        },
      },
    ],
    selected: 0,
  };
  const owner = modelOwner(initial);
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<typeof initial>(
      'm => list(m.rows, r=>r.id, r=><b>{r.hidden ? "hidden" : r.group === m.selected}</b>)',
    ),
    owner.source,
  );
  owner.patch({ selected: 1 });
  expect(host.textContent).toBe('hidden');
  expect(reads).toBe(0);
  stop.dispose();
  owner.dispose();
});

it('refreshes handlers that use the selected value outside a comparison', async () => {
  const calls: number[] = [];
  const initial = {
    rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
    selected: 1,
    pick: (value: number) => calls.push(value),
  };
  const owner = modelOwner(initial);
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<typeof initial>(
      'm => {const pick=m.pick;return list(m.rows,r=>r.id,r=><button onClick={()=>pick(m.selected)}>{r.id === m.selected ? "yes":"no"}</button>)}',
    ),
    owner.source,
  );
  owner.patch({ selected: 2 });
  host.querySelectorAll('button')[2]!.click();
  expect(calls).toEqual([2]);
  stop.dispose();
  owner.dispose();
});

it('skips unchanged observed regions and follows new captures, sources and sites', async () => {
  const a = modelOwner({ label: 'a' });
  const b = modelOwner({ label: 'a' });
  const seen: string[] = [];
  const owner = modelOwner({
    source: a.source,
    tick: 0,
    prefix: 'old',
    flip: false,
    record: (label: string) => {
      seen.push(label);
      return label;
    },
  });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<ReturnType<typeof owner.read>>(
      `({source, prefix, flip, record}) => flip
      ? observe(source, s => <i onClick={() => record(prefix)}>{record(s.label)}</i>)
      : observe(source, s => <button onClick={() => record(prefix)}>{record(s.label)}</button>)`,
    ),
    owner.source,
  );
  const first = host.querySelector('button')!;
  owner.patch({ tick: 1 });
  expect(seen).toEqual(['a']);
  owner.patch({ prefix: 'new' });
  first.click();
  expect(seen).toEqual(['a', 'a', 'new']);
  owner.patch({ source: b.source });
  a.patch({ label: 'stale' });
  expect(seen).toEqual(['a', 'a', 'new', 'a']);
  b.patch({ label: 'b' });
  expect(host.querySelector('button')).toBe(first);
  owner.patch({ flip: true });
  expect(host.querySelector('i')?.textContent).toBe('b');
  stop.dispose();
  b.patch({ label: 'disposed' });
  expect(seen).toEqual(['a', 'a', 'new', 'a', 'b', 'b']);
  owner.dispose();
  a.dispose();
  b.dispose();
});

it('inserts contiguous new rows once and preserves focused survivors across mixed edits', async () => {
  const owner = modelOwner({ rows: [2, 5, 6] });
  const host = document.createElement('div');
  document.body.append(host);
  const stop = dom.mount(
    host,
    await compiledView<{ rows: number[] }>(
      'm => <main>{list(m.rows, n => n, (n, index) => <button>{n}/{index}</button>)}</main>',
    ),
    owner.source,
  );
  const parent = host.querySelector('main')!;
  const focused = parent.querySelectorAll('button')[1]!;
  focused.focus();
  const observer = new MutationObserver(() => {});
  observer.observe(parent, { childList: true });
  owner.patch({ rows: [2, 3, 4, 5, 6] });
  expect(observer.takeRecords().flatMap((record) => Array.from(record.removedNodes))).toEqual([]);
  expect(parent.textContent).toBe('2/03/14/25/36/4');
  owner.patch({ rows: [1, 2, 3, 4, 5] });
  expect(parent.textContent).toBe('1/02/13/24/35/4');
  owner.patch({ rows: [0, 1, 7, 2, 5, 9] });
  expect(parent.textContent).toBe('0/01/17/22/35/49/5');
  owner.patch({ rows: [5, 9, 3, 7, 4] });
  expect(parent.textContent).toBe('5/09/13/27/34/4');
  expect(document.activeElement).toBe(focused);
  observer.disconnect();
  stop.dispose();
  host.remove();
  owner.dispose();
});

it('does not shadow event properties on unrelated targets and handles redispatch', async () => {
  const host = document.createElement('div');
  const calls: EventTarget[] = [];
  const stop = dom.mount(
    host,
    await compiledView<{ track: (target: EventTarget) => void }>(
      'm => <main><button onMouseMove={e=>m.track(e.currentTarget)}/><span/></main>',
    ),
    {
      track: (target) => {
        calls.push(target);
      },
    },
  );
  const event = new MouseEvent('mousemove', { bubbles: true });
  Object.defineProperty(
    event,
    'eventPhase',
    Object.getOwnPropertyDescriptor(Event.prototype, 'eventPhase')!,
  );
  host.querySelector('span')!.dispatchEvent(event);
  expect(Object.hasOwn(event, 'eventPhase')).toBe(true);
  expect(calls).toEqual([]);
  const button = host.querySelector('button')!;
  button.dispatchEvent(event);
  button.dispatchEvent(event);
  expect(calls).toEqual([button, button]);
  stop.dispose();
});

it('resamples opaque methods inside a region when its parent is refreshed', async () => {
  const local = modelOwner({ key: 'name' });
  let value = 'old';
  const owner = modelOwner({
    source: local.source,
    tick: 0,
    store: { get: (key: string) => key + value },
  });
  const host = document.createElement('div');
  const stop = dom.mount(
    host,
    await compiledView<ReturnType<typeof owner.read>>(
      '({source,store})=>observe(source, s=><i>{store.get(s.key)}</i>)',
    ),
    owner.source,
  );
  expect(host.textContent).toBe('nameold');
  value = 'new';
  owner.patch({ tick: 1 });
  expect(host.textContent).toBe('namenew');
  stop.dispose();
  owner.dispose();
  local.dispose();
});

it('compares scalar rows by value for independent cursors, duplicates and reordered items', async () => {
  const calls: number[] = [];
  const initial = {
    rows: [1, 2, 2, 3, 4],
    selected: 1,
    before: 2,
    record: (n: number) => calls.push(n),
  };
  const host = document.createElement('div');
  const owner = modelOwner(initial);
  const stop = dom.mount(
    host,
    await compiledView<typeof initial>(`m => {
    const record = m.record;
    return list(m.rows, (n,i) => {
      record(n);
      return <b>{i}{m.selected === n ? 's' : '-'}{n !== m.before ? '-' : 'b'}</b>
    })
  }`),
    owner.source,
  );
  calls.length = 0;
  owner.patch({ before: 3 });
  expect(calls).toEqual([2, 2, 3]);
  expect(host.textContent).toBe('0s-1--2--3-b4--');
  calls.length = 0;
  owner.patch({ selected: 4 });
  expect(calls).toEqual([1, 4]);
  owner.patch({ rows: [4, 3, 1, 2], before: 2, selected: 1 });
  expect(host.textContent).toBe('0--1--2s-3-b');
  owner.patch({ rows: [4, 3, 1, 2], before: 4 });
  expect(host.textContent).toBe('0-b1--2s-3--');
  stop.dispose();
  owner.dispose();
});

it('does not confuse scalar values with custom keys or skip other captures', async () => {
  const initial = { rows: [10, 20, 30], active: 10, label: 'a' };
  const host = document.createElement('div');
  const owner = modelOwner(initial);
  const stop = dom.mount(
    host,
    await compiledView<typeof initial>(`m =>
    list(m.rows, n => n / 10, n => <button title={m.label}>{n===m.active ? 'x' : '-'}</button>)
  `),
    owner.source,
  );
  owner.patch({ active: 30 });
  expect(host.textContent).toBe('--x');
  owner.patch({ active: 20, label: 'b' });
  expect(host.textContent).toBe('-x-');
  expect([...host.querySelectorAll('button')].map((b) => b.title)).toEqual(['b', 'b', 'b']);
  stop.dispose();
  owner.dispose();
});

it('unblocks direct positional block attributes with baked statics and event bindings cleanly', async () => {
  let clicks = 0;
  const host = document.createElement('div');
  const owner = modelOwner({ alt: false, label: 'one', onClick: () => clicks++ });
  const stop = dom.mount(
    host,
    await compiledView<{ alt: boolean; label: string; onClick: () => void }>(`m =>
      m.alt
        ? <div class="alt"><button onClick={m.onClick}>{m.label}</button></div>
        : <div class="baked" data-mode="primary" title={m.label}><button type="button" class="btn" onClick={m.onClick}><span>{m.label}</span></button></div>
    `),
    owner.source,
  );
  const root = host.firstElementChild as HTMLDivElement;
  expect(root.className).toBe('baked');
  expect(root.getAttribute('data-mode')).toBe('primary');
  expect(root.title).toBe('one');
  const button = root.querySelector('button')!;
  expect(button.getAttribute('type')).toBe('button');
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(clicks).toBe(1);
  // Switching to a different call site on the same root tag unblocks and drops old baked statics.
  owner.patch({ alt: true, label: 'two' });
  expect(host.firstElementChild).toBe(root);
  expect(root.className).toBe('alt');
  expect(root.hasAttribute('data-mode')).toBe(false);
  expect(root.hasAttribute('title')).toBe(false);
  const nextButton = root.querySelector('button')!;
  expect(nextButton.textContent).toBe('two');
  expect(nextButton.hasAttribute('type')).toBe(false);
  nextButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  expect(clicks).toBe(2);
  stop.dispose();
  owner.dispose();
});

it('direct view content recovers from render errors and skips identical props', () => {
  let renders = 0;
  const errors: unknown[] = [];
  const Child = dom.view<{ readonly fail: boolean; readonly text: string }>((p) => {
    renders++;
    if (p.fail) throw new Error('boom');
    return dom.markup('span')(null, p.text);
  });
  const shared = { fail: false, text: 'ok' };
  const Parent = dom.view<{ readonly tick: number; readonly child: typeof shared }>((m) =>
    dom.markup('div')({ 'data-tick': m.tick }, Child.call(undefined as never, m.child)),
  );
  const host = document.createElement('div');
  const owner = modelOwner({ tick: 0, child: shared });
  const stop = dom.mount(host, Parent, owner.source, { onError: (e) => errors.push(e) });
  expect(renders).toBe(1);
  expect(host.textContent).toBe('ok');
  owner.patch({ tick: 1 });
  expect(renders).toBe(1);
  owner.patch({ child: { fail: true, text: 'bad' } });
  expect(errors).toHaveLength(1);
  expect(renders).toBe(2);
  // Retrying with new valid props recovers cleanly.
  owner.patch({ child: { fail: false, text: 'recovered' } });
  expect(host.textContent).toBe('recovered');
  expect(renders).toBe(3);
  stop.dispose();
  owner.dispose();
});
