import { describe, expect, it } from 'vitest';
import { compile, lint } from './compile.js';
import plugin from './oxlint.js';

describe('compiler and lint audit improvements', () => {
  it('runs render_lint on 3-arg list(rows, key, render) callbacks', () => {
    const text = `import { list, view } from 'effectweb';
export const Bad = view((model, send) => (
  <ul>
    {list(
      model.rows,
      (r) => r.id,
      (r) => {
        send('oops');
        return <li>{Math.random()}</li>;
      },
    )}
  </ul>
));`;
    const codes = lint(text, 'bad-list.tsx').map((d) => d.code);
    expect(codes).toContain('EW1003');
    expect(codes.filter((c) => c === 'EW1003').length).toBeGreaterThanOrEqual(2);
  });

  it('rejects async event handlers on custom components (EW1003)', () => {
    const text = `import { view } from 'effectweb';
const Button = view((p) => <button onClick={p.onClick} />);
export const App = view(() => <Button onClick={async () => { await fetch('/x'); }} />);`;
    const codes = lint(text, 'async-comp.tsx').map((d) => d.code);
    expect(codes).toContain('EW1003');
  });

  it('flags inline component/view creation in render and mapSource inside observe callbacks (EW3004)', () => {
    const text = `import { component, mapSource, observe, view } from 'effectweb';
export const A = view(() => {
  const Inner = component({ init: () => ({ x: 0 }) }, view((m) => <span>{m.x}</span>));
  return <Inner />;
});
export function helper(src) {
  return observe(src, (a) => <div>{observe(mapSource(src, (s) => s.b), (b) => b)}</div>);
}`;
    const ew3004 = lint(text, 'inline.tsx').filter((d) => d.code === 'EW3004');
    expect(ew3004.map((d) => d.line)).toEqual([3, 3, 7]);
  });

  it('flags local const setup in view passed to domMount/domBinding (EW3002) and Effect-returning stale domBinding (EW3008)', () => {
    const text = `import { Effect } from 'effect';
import { domBinding, domMount, view } from 'effectweb';
const effSetup = (el, input) => Effect.sync(() => { el.textContent = input(); });
export const A = view((p) => {
  const setup = (el) => { el.title = p.a; };
  return <div use={domMount(setup)}><span use={domBinding(p.a, effSetup)} /></div>;
});`;
    const diags = lint(text, 'bindings.tsx');
    expect(diags.some((d) => d.code === 'EW3002')).toBe(true);
    expect(diags.some((d) => d.code === 'EW3008')).toBe(true);
  });

  it('flags sequence() with dynamic disabled={expr} on inputs (EW3005) while allowing static disabled', () => {
    const text = `import { list, sequence, view } from 'effectweb';
export const Dyn = view((p) => <div>{list(sequence(p.items), (x) => <input disabled={x.off} />)}</div>);
export const Stat = view((p) => <div>{list(sequence(p.items), (x) => <input disabled value={x.v} />)}</div>);`;
    const ew3005 = lint(text, 'seq.tsx').filter((d) => d.code === 'EW3005');
    expect(ew3005.map((d) => d.line)).toEqual([2]);
  });

  it('catches destructured, indexed, and ++ snapshot mutations (EW1007)', () => {
    const text = `import { modelOwner } from 'effectweb';
const owner = modelOwner({ count: 0, items: ['a'], rows: [{ x: 1 }] });
export function bad() {
  const { items } = owner.read();
  items.push('b');
  owner.read().count++;
  owner.read().rows[0].x = 2;
}`;
    const ew1007 = lint(text, 'snap.ts').filter((d) => d.code === 'EW1007');
    expect(ew1007.map((d) => d.line).sort((a, b) => a - b)).toEqual([5, 6, 7]);
  });

  it('allows pure Uint8Array/atob in views and uses accurate message for reassigned local let', () => {
    const pure = `import { view } from 'effectweb';
export const Ok = view((p) => {
  const bytes = new Uint8Array(4);
  return <div>{atob(p.b64)}{bytes.length}</div>;
});`;
    expect(lint(pure, 'pure.tsx')).toEqual([]);

    const reassigned = `import { view } from 'effectweb';
export const Local = view((p) => {
  let fmt = (n) => n;
  if (p.flag) fmt = (n) => n + 1;
  return <div>{fmt(1)}</div>;
});`;
    const diag = lint(reassigned, 'local.tsx')[0]!;
    expect(diag.code).toBe('EW2001');
    expect(diag.message).toContain('Reassigned local variable');
    expect(diag.message).not.toContain('Mutable capture');
  });

  it('hoists destructured list keys and emits RowComparison for destructured rows, records, and Sets', () => {
    const src = `import { list, view } from 'effectweb';
export const A = view((m) => (
  <ul>{list(m.rows, ({ id }) => id, ({ id, name }) => <li class={id === m.sel ? 'on' : ''}>{name}</li>)}</ul>
));
export const B = view((m) => (
  <ul>{list(m.rows, (r) => r.id, (r) => <li>{m.saving[r.id]?.waiting ? '...' : r.name}</li>)}</ul>
));
export const C = view((m) => (
  <ul>{list(m.rows, (r) => r.id, (r) => <li class={m.chosen.has(r.id) ? 'x' : ''}>{r.name}</li>)}</ul>
));`;
    const out = compile(src, 'opt.tsx', { development: false }).code.replace(/\s+/g, '');
    expect(out).toContain('const_ew_i0=({id})=>id;');
    expect(out).toContain('[1,null]');
    expect(out).toContain('["record",1,null]');
    expect(out).toContain('["set",1,null]');
  });

  it('keeps can_direct for static type="text" on controlled input and can_split for classList', () => {
    const src = `import { view } from 'effectweb';
export const Inp = view((m) => <div><input type="text" value={m.v} onInput={m.onInput} /></div>);
export const Pill = view((m) => <div><button type="button" role="switch" classList={{ on: m.on }}>{m.x}</button></div>);`;
    const out = compile(src, 'lower-opt.tsx', { development: false }).code.replace(/\s+/g, '');
    expect(out).toContain('["value","onInput"]');
    expect(out).toContain('"type":"button","role":"switch"');
  });

  it('reports EW1000 only once across oxlint rules on syntax error', () => {
    const reports: string[] = [];
    const sourceCode = { text: 'import { view } from "effectweb"; const x = <div' };
    for (const name of ['valid-view', 'render-safety', 'identity'] as const) {
      plugin.rules[name]
        .create({
          filename: 'broken.tsx',
          sourceCode,
          options: [],
          report: (d) => reports.push(d.message),
        })
        .Program();
    }
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('[EW1000]');
  });
});
