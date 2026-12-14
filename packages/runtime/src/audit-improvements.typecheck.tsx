import { Context, Effect } from 'effect';
import { component, controllerView, domMount, modelOwner, mount, observe, view } from './index.js';

// 1. Prop-less component rejects accidental bogus props while accepting empty `<Counter />`.
const Counter = component(
  { init: () => ({ count: 0 }) },
  view((m, patch) => <button onClick={() => patch({ count: m.count + 1 })}>{m.count}</button>),
);
export const ValidCounter = view(() => <Counter />);
// @ts-expect-error Prop-less component does not accept arbitrary unknown props.
export const InvalidCounter = view(() => <Counter bogus={123} />);

// 2. controllerView rejects Model['actions'] collision when controller returns actions.
export const ConflictController = controllerView(
  {
    // @ts-expect-error Model field `actions` collides with controller actions.
    controller: () => {
      const owner = modelOwner({ actions: ['a', 'b'] });
      return { source: owner.source, lifetime: owner, save: () => {} };
    },
  },
  view((m) => <div>{String(m.actions)}</div>),
);

// 3. CSSProperties accepts standard camelCase, kebab-case, custom `--*`, and `-webkit-*` while rejecting typos.
export const ValidCss = view(() => (
  <div
    style={{
      backgroundColor: 'red',
      'border-color': 'blue',
      zIndex: 10,
      '--accent': '#fff',
      '-webkit-line-clamp': 2,
      padding: 8,
    }}
  />
));
export const InvalidCss = view(() => (
  // @ts-expect-error Typo in CSS property name is rejected.
  <div style={{ bacgroundColor: 'red' }} />
));

// 4. ComponentOwner supports edit and context.
class Svc extends Context.Service<Svc, { readonly v: number }>()('Typecheck/Svc') {}
export const FieldsWithContext = component(
  { context: Context.make(Svc, { v: 1 }), init: () => ({ n: 0 }) },
  (owner) =>
    view((m) => (
      <button
        onClick={() =>
          owner.run(
            'k',
            Effect.flatMap(Svc, (s) => Effect.sync(() => owner.edit('n', (n) => n + s.v))),
            'drop',
          )
        }
      >
        {m.n}
      </button>
    )),
);

// 5. Native `use` accepts arrays and nested arrays.
const m1 = domMount((_el: HTMLDivElement) => {});
const m2 = domMount((_el: HTMLDivElement) => {});
export const ArrayUse = view(() => <div use={[m1, [m2, undefined]]} />);

// 6. Inline selector overload on observe.
const src = modelOwner({ a: 1, b: 'x' }).source;
export const NarrowObserve = view(() =>
  observe(
    src,
    (m) => m.b,
    (b) => <span>{b.toUpperCase()}</span>,
  ),
);

// 7. mount accepts context option.
export function mountWithContext(el: HTMLElement) {
  return mount(el, ValidCounter, {}, { context: Context.make(Svc, { v: 1 }) });
}
