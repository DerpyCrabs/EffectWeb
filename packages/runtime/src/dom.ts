import { ownerDocument, isElement, isFocusable } from './dom-document.js';
import {
  profiling,
  profilingActive,
  profileCall,
  profileFunction,
  profileSetInput,
  profileCause,
} from './profile.js';
export { profileFunction };
import type * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { uiRuntime } from './runtime.js';

import { keyed, identitiesOf } from './collection.js';
import { runAll, reportError, reportSafely, type ReportError } from './errors.js';
import { eventEffects } from './event-effects.js';
// Internal listener ownership, available to runtime contract checks.
export { eventEffects };
/** Development metadata naming where a binding was written; used to locate render failures. */
export interface BindingSource {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly expression: string;
}
import type { Rows } from './index.js';
import type { Identity } from './collection.js';
import { jsxComponent, type JSX } from './jsx.js';
import type { DomMount, DomMountInput } from './mount.js';
import { Settlement } from './settlement.js';
const attachMountKey = Symbol.for('effectweb/attachMount');
type AttachMount = <T extends Element>(
  scope: {
    readonly disposed: boolean;
    readonly report: ReportError;
    readonly settlement: Settlement;
    readonly cleanups: Cleanup[];
  },
  element: T,
  initial: Exclude<DomMountInput<T>, undefined>,
) => (mount: DomMountInput<T>) => void;
import type { Send } from './program.js';
import type { Source } from './source.js';
import { isSource, mountSource } from './controller.js';
type Dependencies = () => readonly unknown[];
type BindingLocation = BindingSource | (() => BindingSource | undefined);
const bindingLocation = (source: BindingLocation | undefined) =>
  typeof source === 'function' ? source() : source;
type Cleanup = () => void;
/** The live first and last DOM node of mounted content. */
export interface ContentRange {
  readonly start: Node;
  readonly end: Node;
}
/**
 * Builds content before `before`. A build that returns its range needs no comment markers
 * around it; a build that returns nothing is wrapped in markers by its owner.
 */
type Build<M, E> = (scope: Scope<M, E>, parent: Node, before: Node | null) => ContentRange | void;
// Development builds know where each binding was written. Name the innermost one in its
// failure, so a report identifies the view instead of only the renderer's stack.
const located = new WeakSet<object>();
function locate(error: unknown, source: BindingLocation | undefined): unknown {
  if (!source || !(error instanceof Error) || located.has(error)) return error;
  const binding = bindingLocation(source);
  if (!binding) return error;
  located.add(error);
  try {
    error.message += `\n    in {${binding.expression}} (${binding.file}:${binding.line}:${binding.column})`;
  } catch {
    // A frozen error keeps its own message.
  }
  return error;
}
function locatedReport(report: ReportError, source: BindingLocation | undefined): ReportError {
  return source && bindingLocation(source) ? (error) => report(locate(error, source)) : report;
}
const equal = (a: readonly unknown[], b: readonly unknown[]) => {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (!Object.is(a[index], b[index])) return false;
  return true;
};

// A model publication reconciles DOM first and controlled dependent properties second.
// Nested child scopes join the same synchronous commit; there is no reactive graph.
let commitDepth = 0;
let drainingCommits = false;
const controlCommits = new Set<() => void>();
function drainControlCommits() {
  drainingCommits = true;
  try {
    for (const apply of controlCommits) {
      controlCommits.delete(apply);
      apply();
    }
  } finally {
    drainingCommits = false;
  }
}
function commitDom<A>(work: () => A): A {
  commitDepth++;
  try {
    return work();
  } finally {
    if (--commitDepth === 0 && !drainingCommits && controlCommits.size) drainControlCommits();
  }
}
function afterDom(apply: () => void) {
  if (commitDepth || drainingCommits) controlCommits.add(apply);
  else apply();
}

/** Compiler implementation. No implicit tracking, proxies, or per-binding subscriptions. */
export class Scope<M, E> {
  readonly jobs: Cleanup[] = [];
  readonly cleanups: Cleanup[] = [];
  disposed = false;
  constructor(
    public value: M,
    readonly send: Send<E>,
    readonly report: ReportError = reportError,
    readonly settlement: Settlement = new Settlement(),
  ) {}
  watch(dependencies: Dependencies, apply: () => void, source?: BindingLocation) {
    let previous = dependencies();
    const update = source
      ? () => {
          try {
            apply();
          } catch (error) {
            throw locate(error, source);
          }
        }
      : apply;
    update();
    if (!previous.length) return;
    const run = () => {
      const next = dependencies();
      if (!equal(previous, next)) {
        update();
        previous = next;
      }
    };
    this.jobs.push(run);
  }
  /** Source notifications cannot reenter a partially replaced child during DOM disposal. */
  publish(value: M) {
    afterDom(() =>
      profiling
        ? profileCall('mounted source', 'publication', 'source notification', () => this.set(value))
        : this.set(value),
    );
  }
  set(value: M) {
    if (this.disposed) return;
    commitDom(() => {
      if (profiling) profileSetInput(this, this.value, value);
      this.value = value;
      for (const job of this.jobs) {
        if (this.disposed) break;
        try {
          job();
        } catch (error) {
          reportSafely(this.report, error);
        }
      }
    });
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.jobs.length = 0;
    runAll(this.cleanups.splice(0).reverse(), this.report);
  }
}
/**
 * The props of a view that sends messages. No props satisfy it, so placing such a view as
 * `<Row … />` is a type error that names the fix.
 */
export interface MessageViewPlacement {
  readonly 'This view sends messages. Give it to component({ init, update }, view) or mount, or pass send to the child as a prop': never;
}
export interface View<M, E> extends JSX.ComponentType {
  (this: never, props: [E] extends [never] ? M : MessageViewPlacement): JSX.Element;
  readonly build: Build<M, E>;
}

/** Untyped callers get an actionable failure instead of silently losing child messages. */
export function unboundSend(_message: unknown): never {
  throw new Error(
    'This view sends messages but has no dispatcher. Mount it through component or mount, or pass send as a prop.',
  );
}

const contentBrand: unique symbol = Symbol('compiled content');
/** Owned markup accepted wherever JSX can render content. */
export interface CompiledContent {
  readonly [contentBrand]: true;
}
interface MountedContent extends ContentRange {
  set(value: unknown): void;
  dispose(): void;
}
type ContentDefinition = {
  /** Present on intrinsic element definitions. */
  readonly tag?: string;
  mount(
    parent: Node,
    before: Node | null,
    value: unknown,
    report: ReportError,
    settlement: Settlement,
  ): MountedContent;
};
type ContentValue = CompiledContent & { definition: ContentDefinition; value?: unknown };
// Placement values are opaque to structural sharing, which only traverses plain data.
class SlotPlacement implements CompiledContent {
  get [contentBrand](): true {
    return true;
  }
  constructor(
    readonly definition: ContentDefinition,
    readonly value: unknown,
  ) {}
}
/**
 * An intrinsic element in JSX output. It is its own mount value, so an element costs one
 * object (plus its children array) per render.
 */
interface StaticDriver {
  readonly template: typeof staticTemplate;
  readonly build: typeof buildStatic;
}
class MarkupPlacement implements CompiledContent {
  get [contentBrand](): true {
    return true;
  }
  readonly value = this;
  constructor(
    readonly definition: ContentDefinition,
    readonly attrs: MarkupAttributes,
    /** One child, or the array of children when `arity` is 2 or more. */
    readonly children: unknown,
    /** The number of fixed children at the call site, or -1 for a single child. */
    readonly arity: number,
    readonly sources: Readonly<Record<string, BindingSource>> | undefined,
    /** Set by `still`: every attribute and child is a literal, so the element can be cloned. */
    readonly still?: StaticDriver,
  ) {}
}
/**
 * The static shape of one JSX call site: tag, attributes and children. Attributes are the
 * hoisted literal object (baked into the skeleton), `null` for none, or `0` when they are
 * dynamic. A child is literal text, `1` for a dynamic position, a nested element's shape, or
 * a hoisted static element.
 */
export type SiteNode = readonly [
  tag: string,
  attrs?: Readonly<Record<string, unknown>> | null | 0,
  children?: readonly (string | 1 | SiteNode | CompiledContent)[],
  dynamicAttrs?: 1 | readonly string[],
];
/**
 * One JSX call site with nested elements: the site's static shape and the values of its
 * dynamic positions in source order (an element's attributes come before its children). A
 * whole element tree costs one object and one array per render.
 */
class BlockPlacement implements CompiledContent {
  get [contentBrand](): true {
    return true;
  }
  readonly value = this;
  constructor(
    readonly definition: ContentDefinition,
    readonly site: SiteNode,
    readonly values: readonly unknown[],
    /** Development metadata for each dynamic position. */
    readonly sources: readonly (BindingSource | undefined)[] | undefined,
  ) {}
}
const holeCounts = new WeakMap<SiteNode, number>();
/** The number of dynamic positions in a shape, including those of its nested elements. */
function holeCount(site: SiteNode): number {
  let count = holeCounts.get(site);
  if (count === undefined) {
    const dyn = site[3];
    count = Array.isArray(dyn) ? dyn.length : site[1] === 0 || dyn === 1 ? 1 : 0;
    if (site[2])
      for (const child of site[2]) {
        if (child === 1) count++;
        else if (typeof child !== 'string' && !(child instanceof MarkupPlacement))
          count += holeCount(child as SiteNode);
      }
    holeCounts.set(site, count);
  }
  return count;
}
/**
 * The element-by-element form of a block, for the paths that reconcile per element: a site
 * that cannot be cloned, or markup from another site arriving at the same position. Nested
 * elements stay blocks of their own shape unless `deep`.
 */
function expand(placement: BlockPlacement, deep: boolean): MarkupPlacement {
  const { values, sources } = placement;
  let cursor = 0;
  const build = (site: SiteNode): MarkupPlacement => {
    const [tag, attrs = null, children, dyn] = site;
    let applied: MarkupAttributes;
    if (Array.isArray(dyn)) {
      const names = dyn as readonly string[];
      const merged: Record<string, unknown> = attrs ? { ...attrs } : {};
      for (let i = 0; i < names.length; i++) merged[names[i]!] = values[cursor++];
      applied = merged;
    } else if (attrs === 0) {
      applied = values[cursor++] as MarkupAttributes;
    } else if (dyn === 1) {
      applied = { ...attrs, ...(values[cursor++] as MarkupAttributes) };
    } else {
      applied = attrs;
    }
    const items: unknown[] = [];
    let source: BindingSource | undefined;
    if (children)
      for (const child of children) {
        if (child === 1) {
          source = sources?.[cursor];
          items.push(values[cursor++]);
        } else if (typeof child === 'string' || child instanceof MarkupPlacement) items.push(child);
        else if (deep) items.push(build(child as SiteNode));
        else {
          const shape = child as SiteNode;
          const end = cursor + holeCount(shape);
          items.push(
            new BlockPlacement(
              markupDefinition(shape[0]),
              shape,
              values.slice(cursor, end),
              sources?.slice(cursor, end),
            ),
          );
          cursor = end;
        }
      }
    const count = items.length;
    return new MarkupPlacement(
      markupDefinition(tag),
      applied,
      count > 1 ? items : items[0],
      count > 1 ? count : -1,
      count === 1 && source ? { children: source } : undefined,
    );
  };
  return build(placement.site);
}
function isContent(value: unknown): value is ContentValue {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    contentBrand in value
  );
}
/** A placement built by another copy of this module: its brand symbol is a different symbol. */
function foreignContent(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    'definition' in value &&
    'value' in value &&
    typeof (value as { definition?: { mount?: unknown } }).definition?.mount === 'function'
  );
}
const foreignContentMessage =
  'This JSX was built by a second copy of effectweb. Two runtime copies are loaded: deduplicate the effectweb dependency (one install, resolve.dedupe, or one import path) so views and the compiled output share a runtime.';
/** Evaluate ordinary synchronous JavaScript for each immutable model publication. */
/* @__NO_SIDE_EFFECTS__ */
export function view<M, E = never>(render: (model: M, send: Send<E>) => JSX.Element): View<M, E> {
  const build: Build<M, E> = (scope, parent, before) => {
    const slot = new ContentSlot(parent, before, scope.report, scope.settlement);
    scope.cleanups.push(() => slot.dispose());
    if (profiling) {
      let initial = true;
      let previous = scope.value;
      const run = () => {
        const cause = initial ? 'initial render' : profileCause(scope);
        initial = false;
        profileCall(render, 'view', cause, () => slot.set(render(scope.value as M, scope.send)));
      };
      run();
      scope.jobs.push(() => {
        const next = scope.value;
        if (!Object.is(previous, next)) {
          run();
          previous = next;
        }
      });
      return slot;
    }
    let previous = scope.value;
    slot.set(render(previous as M, scope.send));
    scope.jobs.push(() => {
      const next = scope.value;
      if (!Object.is(previous, next)) {
        slot.set(render(next as M, scope.send));
        previous = next;
      }
    });
    return slot;
  };
  let content: ContentDefinition | undefined;
  const definition: View<M, E> = Object.assign(
    (props: M | MessageViewPlacement) =>
      new SlotPlacement(
        (content ??= {
          mount: (parent, before, value, report, settlement) =>
            profiling && profilingActive()
              ? new ViewContent(definition, parent, before, value as M, report, settlement)
              : new DirectViewContent(render, parent, before, value as M, report, settlement),
        }),
        props,
      ),
    { build, [jsxComponent]: true as const },
  );
  return definition;
}
/* @__NO_SIDE_EFFECTS__ */
export function compiled<M, E>(build: Build<M, E>): View<M, E> {
  let content: ContentDefinition | undefined;
  const definition: View<M, E> = Object.assign(
    (props: M | MessageViewPlacement) =>
      new SlotPlacement((content ??= viewContent(definition)), props),
    { build, [jsxComponent]: true as const },
  );
  return definition;
}

/** Skip a view only under the caller's explicit equality contract. */
export function memoView<M, E>(
  definition: View<M, E>,
  equals: (previous: M, next: M) => boolean,
): View<M, E> {
  return compiled((scope, parent, before) => {
    const child = new Scope(scope.value, scope.send, scope.report, scope.settlement);
    scope.cleanups.push(() => child.dispose());
    const range = definition.build(child, parent, before);
    scope.jobs.push(() => {
      if (!equals(child.value as M, scope.value as M)) child.set(scope.value);
    });
    return range;
  });
}

const capturedValues = Symbol('captured');
type Captured = { readonly [capturedValues]?: readonly unknown[] };
const capturedObjects = new WeakMap<object, readonly unknown[]>();
/**
 * Compiler output for an inline function, object or array prop of a view: the site it was
 * written at and the outer values it reads. Two values from one site that read the same outer
 * values are the same function, or field-for-field equal data, so the view receiving them is
 * not run again. Objects are tagged aside, so the tag never appears in the value or its
 * development freeze.
 */
export function captured<F extends object>(value: F, values: readonly unknown[]): F {
  if (typeof value === 'function')
    (value as { [capturedValues]?: readonly unknown[] })[capturedValues] = values;
  else capturedObjects.set(value, values);
  return value;
}
const capturesOf = (value: unknown): readonly unknown[] | undefined =>
  typeof value === 'function'
    ? (value as Captured)[capturedValues]
    : typeof value === 'object' && value !== null
      ? capturedObjects.get(value)
      : undefined;
function sameCaptured(previous: unknown, next: unknown): boolean {
  const after = capturesOf(next);
  if (!after) return false;
  const before = capturesOf(previous);
  if (!before || before.length !== after.length) return false;
  for (let index = 0; index < after.length; index++)
    if (!Object.is(before[index], after[index])) return false;
  return true;
}

function sameMarkupAttrs(a: MarkupAttributes, b: MarkupAttributes, depth: number): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b) return false;
  let count = 0;
  for (const key in b) {
    if (!Object.hasOwn(a, key) || !sameValue(a[key], b[key], depth)) return false;
    count++;
  }
  for (const _ in a) count--;
  return count === 0;
}
function sameValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b) || sameCaptured(a, b)) return true;
  if (depth >= 12 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
    return false;
  if (a instanceof BlockPlacement && b instanceof BlockPlacement) {
    if (a.site !== b.site || a.values.length !== b.values.length) return false;
    for (let i = 0; i < a.values.length; i++)
      if (!sameValue(a.values[i], b.values[i], depth + 1)) return false;
    return true;
  }
  if (a instanceof MarkupPlacement && b instanceof MarkupPlacement) {
    return (
      a.definition === b.definition &&
      a.arity === b.arity &&
      sameMarkupAttrs(a.attrs, b.attrs, depth + 1) &&
      sameValue(a.children, b.children, depth + 1)
    );
  }
  if (a instanceof SlotPlacement && b instanceof SlotPlacement) {
    return (
      a.definition === b.definition &&
      (sameValue(a.value, b.value, depth + 1) || sameFields(a.value, b.value, depth + 1))
    );
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i], depth + 1)) return false;
    return true;
  }
  return false;
}
/** Two plain objects with the same keys and identical (or structurally equal compiled) values. */
function sameFields(previous: unknown, next: unknown, depth = 0): boolean {
  if (
    depth >= 12 ||
    previous === null ||
    next === null ||
    typeof previous !== 'object' ||
    typeof next !== 'object'
  )
    return false;
  const prototype: unknown = Object.getPrototypeOf(next);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.getPrototypeOf(previous) !== prototype
  )
    return false;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  let count = 0;
  for (const key in after) {
    if (!Object.hasOwn(before, key) || !sameValue(before[key], after[key], depth + 1)) return false;
    count++;
  }
  for (const _ in before) count--;
  return count === 0;
}
function viewContent<M, E>(definition: View<M, E>): ContentDefinition {
  return {
    mount: (parent, before, value, report, settlement) =>
      new ViewContent(definition, parent, before, value as M, report, settlement),
  };
}

/**
 * The range of a build that did not report one: its single root element when that is all it
 * added after `mark`, otherwise a pair of markers placed around what it added.
 */
function boundRange(fragment: DocumentFragment, mark: Node | null): ContentRange {
  const first = mark ? mark.nextSibling : fragment.firstChild;
  if (first && first === fragment.lastChild && isElement(first))
    return { start: first, end: first };
  const document = ownerDocument(fragment);
  const start = document.createComment('');
  const end = document.createComment('');
  fragment.insertBefore(start, first);
  fragment.appendChild(end);
  return { start, end };
}
function removeAfter(parent: Node, mark: Node | null) {
  while (parent.lastChild && parent.lastChild !== mark) parent.removeChild(parent.lastChild);
}
/** Content built by a builder into its own scope, mounted at one position. */
class BuiltContent<A, E> implements MountedContent {
  protected scope!: Scope<A, E>;
  private range!: ContentRange;
  protected place(scope: Scope<A, E>, build: Build<A, E>, parent: Node, before: Node | null) {
    this.scope = scope;
    // Content appended to a detached build fragment is built in place: its owner inserts
    // that fragment once, so a fragment of its own would only move the nodes twice.
    const direct = parent.nodeType === 11 && before === null;
    const fragment = direct ? (parent as DocumentFragment) : buildFragment(parent);
    const mark = direct ? parent.lastChild : null;
    let built: ContentRange | void;
    try {
      built = build(scope, fragment, null);
    } catch (error) {
      scope.dispose();
      if (direct) removeAfter(fragment, mark);
      throw error;
    }
    // Content that reports its own range needs no markers around it.
    this.range = built ?? boundRange(fragment, mark);
    if (direct) {
      if (scope.disposed) removeAfter(fragment, mark);
    } else if (!scope.disposed) parent.insertBefore(fragment, before);
  }
  get start(): Node {
    return this.range.start;
  }
  get end(): Node {
    return this.range.end;
  }
  set(value: unknown) {
    this.scope.set(value as A);
  }
  dispose() {
    const scope = this.scope;
    if (scope.disposed) return;
    const removedByAncestor = detaching;
    const start = this.range.start;
    const end = this.range.end;
    detached(() => scope.dispose());
    if (!removedByAncestor) remove(start, end);
  }
}
class DefinedContent<A> extends BuiltContent<A, never> {
  constructor(
    build: Build<A, never>,
    parent: Node,
    before: Node | null,
    value: A,
    report: ReportError,
    settlement: Settlement,
  ) {
    super();
    this.place(new Scope(value, unboundSend, report, settlement), build, parent, before);
  }
}
/* @__NO_SIDE_EFFECTS__ */
function contentDefinition<A>(build: Build<A, never>): ContentDefinition {
  return {
    mount: (parent, before, value, report, settlement) =>
      new DefinedContent(build, parent, before, value as A, report, settlement),
  };
}
/** Direct placement of a plain `view()`: owns one slot without a Scope or build fragment. */
class DirectViewContent<M, E> implements MountedContent {
  private readonly slot: ContentSlot;
  private model: M;
  private disposed = false;
  constructor(
    private readonly render: (model: M, send: Send<E>) => JSX.Element,
    parent: Node,
    before: Node | null,
    model: M,
    private readonly report: ReportError,
    settlement: Settlement,
  ) {
    this.model = model;
    this.slot = new ContentSlot(parent, before, report, settlement);
    try {
      this.slot.set(render(model, unboundSend as Send<E>));
    } catch (error) {
      this.disposed = true;
      this.slot.discard();
      throw error;
    }
  }
  get start(): Node {
    return this.slot.start;
  }
  get end(): Node {
    return this.slot.end;
  }
  set(value: unknown) {
    if (this.disposed) return;
    const next = value as M;
    if (Object.is(next, this.model) || sameFields(this.model, next)) return;
    commitDepth++;
    try {
      this.slot.set(this.render(next, unboundSend as Send<E>));
      if (!this.disposed) this.model = next;
    } catch (error) {
      reportSafely(this.report, error);
    } finally {
      if (--commitDepth === 0 && !drainingCommits && controlCommits.size) drainControlCommits();
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (detaching) this.slot.dispose();
    else this.slot.discard();
  }
}
/** A child view receives its model directly; message authority belongs to its owner. */
class ViewContent<M, E> extends BuiltContent<M, E> {
  constructor(
    definition: View<M, E>,
    parent: Node,
    before: Node | null,
    model: M,
    report: ReportError,
    settlement: Settlement,
  ) {
    super();
    const scope = new Scope<M, E>(model, unboundSend, report, settlement);
    this.place(scope, definition.build, parent, before);
  }
  override set(value: unknown) {
    const next = value as M;
    const scope = this.scope;
    // JSX builds a new props object on every render. Views are pure, so props whose
    // fields are all identical render the same content and are skipped.
    if (next !== scope.value && sameFields(scope.value, next)) return;
    scope.set(next);
  }
}

type MarkupAttributes = Readonly<Record<string, unknown>> | null | undefined;
type MarkupValue = MarkupPlacement | BlockPlacement;
const noAttributes: Readonly<Record<string, unknown>> = /* @__PURE__ */ Object.freeze({});
const markupDefinitions = new Map<string, ContentDefinition>();
/**
 * JSX factories preserve host identity by element type; source locations are metadata only.
 * Attributes arrive separately from children, so a literal attribute object hoisted by the
 * compiler keeps its identity and skips reconciliation entirely.
 */
function markupDefinition(tag: string): ContentDefinition {
  let definition = markupDefinitions.get(tag);
  if (!definition) {
    definition = {
      tag,
      mount: (parent, before, value, report, settlement) =>
        new ElementMount(tag, parent, before, value as MarkupValue, report, settlement),
    };
    markupDefinitions.set(tag, definition);
  }
  return definition;
}
export function markup(
  tag: string,
  sources?: Readonly<Record<string, BindingSource>>,
  features?: DomFeature | readonly DomFeature[],
): (attrs: MarkupAttributes, ...children: unknown[]) => JSX.Element {
  const element = markupDefinition(tag);
  let ready = !features;
  return (attrs, ...children) => {
    if (!ready) {
      ready = true;
      enableFeatures(features!);
    }
    const count = children.length;
    return new MarkupPlacement(
      element,
      attrs,
      // Spread attributes may carry children; JSX children at the call site take precedence.
      count > 1 ? children : count ? children[0] : attrs?.children,
      count > 1 ? count : -1,
      sources,
    );
  };
}

/**
 * A call site whose element contains nested elements. The compiler records the tree's static
 * shape once and passes only the values of its dynamic positions on each render.
 */
export function block(
  site: SiteNode,
  sources?: readonly (BindingSource | undefined)[],
  features?: DomFeature | readonly DomFeature[],
): (...values: unknown[]) => JSX.Element {
  const element = markupDefinition(site[0]);
  let ready = !features;
  return (...values) => {
    if (!ready) {
      ready = true;
      enableFeatures(features!);
    }
    return new BlockPlacement(element, site, values, sources);
  };
}

/**
 * Mark an element whose attributes and children are all literals. The compiler applies it to
 * hoisted static JSX; such an element is built once and cloned for every later mount.
 */
export function still(content: JSX.Element): JSX.Element {
  if (content instanceof MarkupPlacement)
    return new MarkupPlacement(
      content.definition,
      content.attrs,
      content.children,
      content.arity,
      content.sources,
      staticDriver,
    );
  return content;
}

// Elements with their own state or loading behaviour are always created, never cloned.
let untemplated: Set<string> | undefined;
// Elements that start loading or playing from their attributes, even outside the document.
const loading = /* @__PURE__ */ wordSet('iframe video audio object embed script');
const templates = new WeakMap<
  Document,
  WeakMap<object, { html?: Element | null; svg?: Element | null }>
>();
function cachedTemplate<T extends object>(
  document: Document,
  key: T,
  svg: boolean,
  build: () => Element | undefined,
): Element | undefined {
  let cache = templates.get(document);
  if (!cache) templates.set(document, (cache = new WeakMap()));
  let entry = cache.get(key);
  if (!entry) cache.set(key, (entry = {}));
  const mode = svg ? 'svg' : 'html';
  let template = entry[mode];
  if (template === undefined) entry[mode] = template = build() ?? null;
  return template ?? undefined;
}
function staticTemplate(
  document: Document,
  tag: string,
  value: MarkupPlacement,
  svg: boolean,
): Element | undefined {
  return cachedTemplate(document, value, svg, () => buildStatic(document, tag, value, svg));
}
function buildStatic(
  document: Document,
  tag: string,
  value: MarkupPlacement,
  svg: boolean,
): Element | undefined {
  if (
    (untemplated ??= wordSet(
      'input textarea select option optgroup iframe video audio object embed script canvas',
    )).has(tag) ||
    tag.includes('-')
  )
    return undefined;
  const node = svg ? document.createElementNS(svgNamespace, tag) : document.createElement(tag);
  const attrs = value.attrs;
  if (attrs)
    for (const name in attrs) {
      const item = attrs[name];
      if (
        name === 'children' ||
        name === 'use' ||
        name === 'value' ||
        name === 'checked' ||
        name === 'key' ||
        name === 'ref' ||
        name === 'innerHTML' ||
        isEvent(name) ||
        (typeof item !== 'string' && typeof item !== 'number' && item !== true)
      )
        return undefined;
      setAttr(node, name, item);
    }
  const nested = node.namespaceURI === svgNamespace && node.localName !== 'foreignObject';
  const children = value.children;
  const items =
    value.arity >= 0 ? (children as readonly unknown[]) : children === undefined ? [] : [children];
  for (const item of items) {
    if (typeof item === 'string' || typeof item === 'number')
      node.appendChild(document.createTextNode(String(item)));
    else if (item instanceof MarkupPlacement && item.still) {
      const childTag = item.definition.tag!;
      const child = buildStatic(document, childTag, item, childTag === 'svg' || nested);
      if (!child) return undefined;
      node.appendChild(child);
    } else return undefined;
  }
  return node;
}
const staticDriver: StaticDriver = { template: staticTemplate, build: buildStatic };

/** The detached element tree of a call site, cloned for every mount of that site. */
function siteSkeleton(document: Document, site: SiteNode, svg: boolean): Element | undefined {
  return cachedTemplate(document, site, svg, () => buildSkeleton(document, site, svg));
}
function buildSkeleton(document: Document, site: SiteNode, svg: boolean): Element | undefined {
  const [tag, attrs, children] = site;
  if (attrs && loading.has(tag)) return undefined;
  const node = svg ? document.createElementNS(svgNamespace, tag) : document.createElement(tag);
  if (attrs) for (const name in attrs) setAttr(node, name, attrs[name]);
  if (children) {
    const nested = node.namespaceURI === svgNamespace && node.localName !== 'foreignObject';
    for (const child of children) {
      if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      // Each dynamic position is an empty text node: dynamic text only has to set its data.
      else if (child === 1) node.appendChild(document.createTextNode(''));
      else if (child instanceof MarkupPlacement) {
        const tagName = child.definition.tag!;
        const built = child.still?.build(document, tagName, child, tagName === 'svg' || nested);
        if (!built) return undefined;
        node.appendChild(built);
      } else {
        const shape = child as SiteNode;
        const built = buildSkeleton(document, shape, shape[0] === 'svg' || nested);
        if (!built) return undefined;
        node.appendChild(built);
      }
    }
  }
  return node;
}

interface BindingPlan {
  readonly attrs: SiteNode[1];
  readonly directAttrs: readonly string[] | undefined;
  readonly children: readonly { skip: number; nested: BindingPlan | undefined }[];
  holeNames?: readonly (string | undefined)[];
}
const bindingPlans = new WeakMap<SiteNode, BindingPlan>();
function bindingPlan(site: SiteNode): BindingPlan {
  const cached = bindingPlans.get(site);
  if (cached) return cached;
  const children: { skip: number; nested: BindingPlan | undefined }[] = [];
  let skip = 0;
  if (site[2])
    for (const child of site[2]) {
      if (child === 1) {
        children.push({ skip, nested: undefined });
        skip = 0;
        continue;
      }
      if (typeof child !== 'string' && !(child instanceof MarkupPlacement)) {
        const nested = bindingPlan(child as SiteNode);
        if (nested.attrs === 0 || nested.directAttrs || nested.children.length) {
          children.push({ skip, nested });
          skip = 0;
          continue;
        }
      }
      skip++;
    }
  const dyn = site[3];
  const directAttrs = Array.isArray(dyn) ? (dyn as readonly string[]) : undefined;
  const attrs = site[1] ?? null;
  const hasDynamicObj = !directAttrs && (attrs === 0 || dyn === 1);
  const plan: BindingPlan = { attrs: hasDynamicObj ? (0 as const) : attrs, directAttrs, children };
  bindingPlans.set(site, plan);
  return plan;
}
function collectHoleNames(plan: BindingPlan, out: (string | undefined)[]) {
  if (plan.directAttrs) {
    for (let i = 0; i < plan.directAttrs.length; i++) out.push(plan.directAttrs[i]);
  } else if (plan.attrs === 0) {
    out.push(undefined);
  }
  for (let i = 0; i < plan.children.length; i++) {
    const child = plan.children[i]!;
    if (child.nested) collectHoleNames(child.nested, out);
    else out.push(undefined);
  }
}
function planHoleNames(plan: BindingPlan): readonly (string | undefined)[] {
  let names = plan.holeNames;
  if (!names) {
    const out: (string | undefined)[] = [];
    collectHoleNames(plan, out);
    plan.holeNames = names = out;
  }
  return names;
}

// Properties a user or a form reset can change without a publication. A bound one is written
// back from the model after handled edits and resets. A form-associated custom element (a
// hyphenated name) resets its own value through formResetCallback, so its value is a control too.
const isControl = (element: Element, name: string) => {
  switch (name) {
    case 'value': {
      const tag = element.tagName;
      return (
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.localName.includes('-')
      );
    }
    case 'checked':
      return element.tagName === 'INPUT';
    case 'selected':
      return element.tagName === 'OPTION';
    default:
      return false;
  }
};

/** Content that is shown as text: a position holding it needs no slot. */
const plain = (value: unknown): value is string | number | bigint | boolean | null | undefined =>
  value == null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean' ||
  typeof value === 'bigint';
const plainText = (value: string | number | bigint | boolean | null | undefined): string =>
  value == null || typeof value === 'boolean' ? '' : String(value);

const CHILD_NONE = 0;
const CHILD_TEXT = 1;
const CHILD_SINGLE = 2;
const CHILD_FIXED = 3;
const CHILD_STATIC = 4;
type Children = 0 | 1 | 2 | 3 | 4;
/**
 * One mounted intrinsic element. It reconciles its attributes and children directly and
 * allocates an owner scope only for events, controls and DOM bindings, so an element that
 * owns nothing costs one object and no extra DOM nodes.
 */
class ElementMount implements MountedContent {
  readonly node: Element;
  disposed = false;
  private attrs: MarkupAttributes;
  private applied: Readonly<Record<string, unknown>> = noAttributes;
  private attrsFailed = false;
  private bindings: Record<string, Binding | undefined> | undefined;
  private kind: Children = CHILD_NONE;
  private children: unknown;
  private childrenFailed = false;
  private textNode: Text | undefined;
  private slot: ContentSlot | undefined;
  private slots: ContentSlot[] | undefined;
  /** The call site this element was cloned from, while it is still managed as a block. */
  private block: SiteNode | undefined;
  /**
   * In block mode: the dynamic positions of the site, in source order. An element with
   * dynamic attributes is its own position; for the root element that is this mount. A
   * position showing plain text is just its text node, and becomes a slot the first time it
   * receives markup.
   */
  private holes: Array<ElementMount | ContentSlot | Text | Element | Binding> | undefined;
  /** Hole kinds parallel to `holes`: 0 = Text, 1 = ElementMount, 2 = ContentSlot, 3 = direct plain attr (Element), 4 = direct Binding. */
  private holeKinds: number[] | undefined;
  private holeNames: readonly (string | undefined)[] | undefined;
  private failedHoles: Set<number> | undefined;
  /** In block mode: the select elements among the positions. */
  private selects: ElementMount[] | undefined;
  private selectBindings: Binding[] | undefined;
  private cursor = 0;
  /** The last value applied in block mode; it describes the nodes when unblocking. */
  private placed: BlockPlacement | undefined;
  private readonly select: boolean;
  constructor(
    tag: string,
    parent: Node,
    before: Node | null,
    input: MarkupValue | undefined,
    private readonly report: ReportError,
    private readonly settlement: Settlement,
    adopted?: Element,
  ) {
    if (adopted || !input) {
      // An existing element of a cloned site.
      this.node = adopted!;
      this.select = adopted!.tagName === 'SELECT';
      return;
    }
    const svg = tag === 'svg' || svgChildren(parent);
    let value: MarkupPlacement;
    if (input instanceof BlockPlacement) {
      const site = input.site;
      const skeleton = siteSkeleton(ownerDocument(parent), site, svg);
      if (skeleton) {
        // Clone the site's static tree and bind only its dynamic positions.
        this.node = skeleton.cloneNode(true) as Element;
        this.select = tag === 'select';
        const plan = bindingPlan(site);
        this.block = site;
        this.holes = [];
        this.holeKinds = [];
        this.holeNames = planHoleNames(plan);
        this.placed = input;
        try {
          this.bindBlock(plan, this.node, input, true);
        } catch (error) {
          this.abort();
          throw error;
        }
        parent.insertBefore(this.node, before);
        return;
      }
      value = expand(input, false);
    } else value = input;
    const template = value.still
      ? value.still.template(ownerDocument(parent), tag, value, svg)
      : undefined;
    if (template) {
      this.node = template.cloneNode(true) as Element;
      this.select = false;
      this.adoptAttrs(value.attrs);
      this.children = value.children;
      this.kind = CHILD_STATIC;
    } else {
      const doc = ownerDocument(parent);
      this.node = svg ? doc.createElementNS(svgNamespace, tag) : doc.createElement(tag);
      this.select = tag === 'select';
      try {
        this.applyAttributes(value.attrs ?? noAttributes);
        this.attrs = value.attrs;
        this.applyChildren(value.children, value.arity, value.sources?.children);
        this.children = value.children;
      } catch (error) {
        this.abort();
        throw locate(error, value.sources?.children);
      }
    }
    parent.insertBefore(this.node, before);
  }
  private abort() {
    this.disposed = true;
    detached(() => this.release());
  }
  private adoptAttrs(attrs: MarkupAttributes) {
    this.attrs = attrs;
    this.applied = attrs ?? noAttributes;
  }
  get start(): Node {
    return this.node;
  }
  get end(): Node {
    return this.node;
  }
  set(input: unknown) {
    if (this.disposed) return;
    let value: MarkupPlacement;
    if (input instanceof BlockPlacement) {
      if (input.site === this.block) {
        // The same call site: only its dynamic positions can differ.
        if (input !== this.placed) {
          this.updateBlock(input.values);
          this.placed = input;
        }
        return;
      }
      value = expand(input, false);
    } else value = input as MarkupPlacement;
    // Markup from another site reconciles element by element.
    if (this.block) this.unblock();
    this.updateAttributes(value.attrs);
    if (this.disposed) return;
    if (value.children !== this.children || this.childrenFailed) {
      const source = value.sources?.children;
      try {
        this.applyChildren(value.children, value.arity, source);
        this.children = value.children;
        this.childrenFailed = false;
      } catch (error) {
        this.childrenFailed = true;
        reportSafely(this.report, locate(error, source));
      }
      if (this.disposed) return;
    }
    if (this.select) this.reselect();
  }
  private ownedBinding(node: Element, name: string, val: unknown): Scope<unknown, never> {
    const owned = new Scope<unknown, never>(val, unboundSend, this.report, this.settlement);
    const deps = () => [owned.value];
    const read = () => owned.value;
    if (name === 'use') attach(owned, node, deps, read as () => DomMount | undefined);
    else if (activeControls) activeControls.bind(owned, node, name, deps, read);
    else setAttr(node, name, val);
    return owned;
  }
  private reselect() {
    const binding = this.bindings?.['value'];
    if (binding) binding.set(binding.value);
  }
  private adoptNode(node: Element) {
    return new ElementMount('', node, null, undefined, this.report, this.settlement, node);
  }
  /** Bind the dynamic positions of a cloned site, in source order. */
  private bindBlock(plan: BindingPlan, node: Element, value: BlockPlacement, root: boolean) {
    const holes = this.holes!;
    const kinds = this.holeKinds!;
    const { attrs, directAttrs, children } = plan;
    const values = value.values;
    if (directAttrs) {
      for (let i = 0; i < directAttrs.length; i++) {
        const name = directAttrs[i]!;
        const val = values[this.cursor++];
        if (isEvent(name)) {
          if (activeEvents) {
            holes.push(activeEvents(node, name, val, this.report, this.settlement));
            kinds.push(4);
          }
        } else if (name === 'use' || isControl(node, name)) {
          const owned = this.ownedBinding(node, name, val);
          if (node.tagName === 'SELECT' && name === 'value')
            (this.selectBindings ??= []).push(owned);
          holes.push(owned);
          kinds.push(4);
        } else {
          setAttr(node, name, val, true);
          holes.push(node);
          kinds.push(3);
        }
      }
    } else if (attrs === 0) {
      const mount = root ? this : this.adoptNode(node);
      holes.push(mount);
      kinds.push(1);
      if (mount.select) (this.selects ??= []).push(mount);
      const applied = values[this.cursor++] as MarkupAttributes;
      mount.applyAttributes(applied ?? noAttributes, true);
      mount.attrs = applied;
    } else if (root) this.adoptAttrs(attrs);
    let dom = children.length ? node.firstChild : null;
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      for (let skip = child.skip; skip > 0; skip--) dom = dom!.nextSibling;
      if (!child.nested) {
        const position = this.cursor++;
        const shown = values[position];
        if (plain(shown)) {
          const text = plainText(shown);
          if (text !== '') (dom as Text).data = text;
          holes.push(dom as Text);
          kinds.push(0);
          dom = dom!.nextSibling;
          continue;
        }
        const slot = ContentSlot.ofText(
          dom as Text,
          unset,
          this.report,
          this.settlement,
          value.sources?.[position],
        );
        holes.push(slot);
        kinds.push(2);
        slot.set(shown);
        dom = slot.end.nextSibling;
        continue;
      }
      this.bindBlock(child.nested, dom as Element, value, false);
      dom = dom!.nextSibling;
    }
  }
  /** Apply new values from the same site to its dynamic positions. */
  private updateBlock(values: readonly unknown[]) {
    const holes = this.holes!;
    const kinds = this.holeKinds!;
    const holeNames = this.holeNames!;
    const failed = this.failedHoles;
    const placed = this.placed!;
    const previous = placed.values;
    for (let index = 0; index < holes.length; index++) {
      const kind = kinds[index]!;
      const next = values[index];
      if (kind >= 3) {
        if (!Object.is(previous[index], next) || (failed !== undefined && failed.has(index))) {
          try {
            if (kind === 3) setAttr(holes[index] as Element, holeNames[index]!, next, false);
            else (holes[index] as Binding).set(next);
            if (failed !== undefined) failed.delete(index);
          } catch (error) {
            (this.failedHoles ??= new Set()).add(index);
            reportSafely(this.report, error);
          }
        }
      } else if (kind === 0) {
        if (!Object.is(previous[index], next)) {
          const hole = holes[index] as Text;
          if (plain(next)) {
            const text = plainText(next);
            if (hole.data !== text) hole.data = text;
          } else {
            // The position receives markup for the first time: it needs a slot from now on.
            const slot = ContentSlot.ofText(
              hole,
              previous[index],
              this.report,
              this.settlement,
              placed.sources?.[index],
            );
            holes[index] = slot;
            kinds[index] = 2;
            try {
              slot.set(next);
            } catch (error) {
              reportSafely(this.report, error);
            }
          }
        }
      } else if (kind === 1) {
        (holes[index] as ElementMount).updateAttributes(next as MarkupAttributes);
      } else {
        try {
          (holes[index] as ContentSlot).set(next);
        } catch (error) {
          reportSafely(this.report, error);
        }
      }
      if (this.disposed) return;
    }
    const selects = this.selects;
    if (selects) for (const select of selects) select.reselect();
    const selectBindings = this.selectBindings;
    if (selectBindings) for (const binding of selectBindings) binding.set(binding.value);
  }
  /** Apply attributes, reporting a failure and retrying on the next publication. */
  private updateAttributes(attrs: MarkupAttributes) {
    if (attrs === this.attrs && !this.attrsFailed) return;
    try {
      this.applyAttributes(attrs ?? noAttributes);
      this.attrs = attrs;
      this.attrsFailed = false;
    } catch (error) {
      this.attrsFailed = true;
      reportSafely(this.report, error);
    }
  }
  /**
   * Turn the block back into ordinary per-element mounts over the same nodes, so markup from
   * another call site reconciles in place: elements, bindings and child state are all kept.
   */
  private unblock() {
    const site = this.block!;
    const tree = expand(this.placed!, true);
    this.block = undefined;
    // The root's own attributes are the first positions when they are dynamic.
    const dyn = site[3];
    if (Array.isArray(dyn)) {
      this.cursor = 0;
      this.adoptDirectAttrs(this, dyn as readonly string[], tree.attrs);
    } else {
      this.cursor = site[1] === 0 || dyn === 1 ? 1 : 0;
      if (dyn === 1) this.adoptAttrs(tree.attrs);
    }
    this.adoptChildren(this, site, tree);
    this.holes =
      this.holeKinds =
      this.holeNames =
      this.failedHoles =
      this.selects =
      this.selectBindings =
      this.placed =
        undefined;
  }
  private adoptDirectAttrs(mount: ElementMount, names: readonly string[], attrs: MarkupAttributes) {
    const holes = this.holes!;
    const kinds = this.holeKinds!;
    mount.adoptAttrs(attrs);
    for (let i = 0; i < names.length; i++) {
      const pos = this.cursor++;
      if (kinds[pos] === 4) {
        const bindings = (mount.bindings ??= Object.create(null) as Record<
          string,
          Binding | undefined
        >);
        bindings[names[i]!] = holes[pos] as Binding;
      }
    }
  }
  private adoptChildren(mount: ElementMount, site: SiteNode, value: MarkupPlacement) {
    const children = site[2];
    const node = mount.node;
    mount.children = value.children;
    if (!children || children.length === 0) return;
    if (children.length === 1) {
      const child = children[0]!;
      if (child === 1) {
        mount.kind = CHILD_SINGLE;
        mount.slot = this.adoptSlot(value.children);
      } else if (typeof child === 'string') {
        mount.kind = CHILD_TEXT;
        mount.textNode = node.firstChild as Text;
      } else {
        const placement = value.children as MarkupPlacement;
        mount.kind = CHILD_SINGLE;
        mount.slot = ContentSlot.holding(
          node,
          placement,
          this.adoptElement(child, node.firstChild as Element, placement),
          this.report,
          this.settlement,
        );
      }
      return;
    }
    const items = value.children as readonly unknown[];
    const slots: ContentSlot[] = [];
    let dom = node.firstChild;
    for (let index = 0; index < children.length; index++) {
      const child = children[index]!;
      if (child === 1) {
        const slot = this.adoptSlot(items[index]);
        slots.push(slot);
        dom = slot.end.nextSibling;
        continue;
      }
      if (typeof child === 'string')
        slots.push(ContentSlot.ofText(dom as Text, items[index], this.report, this.settlement));
      else {
        const placement = items[index] as MarkupPlacement;
        slots.push(
          ContentSlot.holding(
            undefined,
            placement,
            this.adoptElement(child, dom as Element, placement),
            this.report,
            this.settlement,
          ),
        );
      }
      dom = dom!.nextSibling;
    }
    mount.kind = CHILD_FIXED;
    mount.slots = slots;
  }
  /** The slot of the next dynamic position, which shows `shown`. */
  private adoptSlot(shown: unknown): ContentSlot {
    const hole = this.holes![this.cursor++] as ContentSlot | Text;
    return hole instanceof ContentSlot
      ? hole
      : ContentSlot.ofText(hole, shown, this.report, this.settlement);
  }
  private adoptElement(
    child: SiteNode | CompiledContent,
    node: Element,
    placement: MarkupPlacement,
  ): ElementMount {
    if (child instanceof MarkupPlacement) {
      // A hoisted static element: its subtree stays an unmanaged clone.
      const fixed = this.adoptNode(node);
      fixed.adoptAttrs(placement.attrs);
      fixed.children = placement.children;
      fixed.kind = CHILD_STATIC;
      return fixed;
    }
    const shape = child as SiteNode;
    const dyn = shape[3];
    const dynObj = !Array.isArray(dyn) && (shape[1] === 0 || dyn === 1);
    const mount = dynObj ? (this.holes![this.cursor++] as ElementMount) : this.adoptNode(node);
    if (Array.isArray(dyn)) this.adoptDirectAttrs(mount, dyn as readonly string[], placement.attrs);
    else if (!dynObj || dyn === 1) mount.adoptAttrs(placement.attrs);
    this.adoptChildren(mount, shape, placement);
    return mount;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const removedByAncestor = detaching;
    if (this.holes?.length || this.slots || this.slot || this.bindings)
      detached(() => this.release());
    if (!removedByAncestor) this.node.remove();
  }
  release() {
    let errors: unknown[] | undefined;
    const stop = (item: { dispose(): void } | ElementMount, isMount?: boolean) => {
      try {
        if (isMount) (item as ElementMount).release();
        else (item as { dispose(): void }).dispose();
      } catch (error) {
        (errors ??= []).push(error);
      }
    };
    const holes = this.holes;
    const kinds = this.holeKinds;
    if (holes && kinds) {
      let hasDirectBindings = false;
      for (let index = 0; index < holes.length; index++) {
        const kind = kinds[index]!;
        if (kind === 0 || kind === 3) continue;
        if (kind === 4) {
          hasDirectBindings = true;
          continue;
        }
        const hole = holes[index]!;
        if (hole !== this) stop(hole as ElementMount | ContentSlot, kind === 1);
      }
      if (hasDirectBindings)
        for (let index = holes.length - 1; index >= 0; index--)
          if (kinds[index] === 4) stop(holes[index] as Binding);
    }
    const slots = this.slots;
    if (slots) for (let index = 0; index < slots.length; index++) stop(slots[index]!);
    if (this.slot) stop(this.slot);
    const bindings = this.bindings;
    if (bindings) {
      // Bindings are released in reverse order of their creation.
      const names = Object.keys(bindings);
      this.bindings = undefined;
      for (let index = names.length - 1; index >= 0; index--) {
        const b = bindings[names[index]!];
        if (b) stop(b);
      }
    }
    if (errors) reportSafely(this.report, new AggregateError(errors, 'UI work failed'));
  }
  /**
   * Reconcile merged JSX attributes. Each host, event and control owns its cleanup. `fresh`
   * marks a cloned element that has no attributes of its own yet.
   */
  applyAttributes(next: Readonly<Record<string, unknown>>, fresh = false) {
    const element = this.node;
    const previous = this.applied;
    if (previous !== noAttributes)
      for (const name in previous) {
        if (name === 'children' || Object.hasOwn(next, name)) continue;
        const binding = this.bindings?.[name];
        if (binding) {
          binding.dispose();
          delete this.bindings![name];
        }
        if (name !== 'use' && !isEvent(name)) setAttr(element, name, undefined);
      }
    // A control's value is constrained by its other attributes (type, min, max, step,
    // multiple), so controls are applied after everything else whatever order the markup uses.
    let controls: string[] | undefined;
    let constrained = false;
    for (const name in next) {
      // Children carried by a spread render as element content.
      if (name === 'children') continue;
      if (name === 'key' || name === 'ref' || name === 'innerHTML')
        throw new Error(
          `Spread attribute ${name} is unsupported. Use collections, DOM hosts, or JSX children.`,
        );
      if (isControl(element, name)) {
        (controls ??= []).push(name);
        continue;
      }
      const value = next[name];
      if (name === 'use' || isEvent(name)) {
        this.bind(name, value, false);
        continue;
      }
      if (fresh || !Object.hasOwn(previous, name) || !Object.is(previous[name], value)) {
        if (controlConstraints.has(name)) constrained = true;
        setAttr(element, name, value, fresh);
      }
    }
    if (controls) for (const name of controls) this.bind(name, next[name], constrained);
    this.applied = next;
  }
  private bind(name: string, value: unknown, constrained: boolean) {
    const binding = this.bindings?.[name];
    if (binding) {
      // The browser may have clamped an unchanged value under the previous constraints.
      if (!Object.is(binding.value, value) || constrained) binding.set(value);
      return;
    }
    const bindings = (this.bindings ??= Object.create(null) as Record<string, Binding | undefined>);
    bindings[name] = isEvent(name)
      ? activeEvents!(this.node, name, value, this.report, this.settlement)
      : this.ownedBinding(this.node, name, value);
  }
  /** Element content: plain text, one slot per fixed child, or one slot for a dynamic child. */
  private applyChildren(value: unknown, arity: number, source: BindingLocation | undefined) {
    const node = this.node;
    if (arity >= 0) {
      const items = value as readonly unknown[];
      if (this.kind === CHILD_FIXED && this.slots!.length === items.length) {
        const slots = this.slots!;
        for (let index = 0; index < items.length; index++) {
          try {
            slots[index]!.set(items[index]);
          } catch (error) {
            reportSafely(this.report, error);
          }
          if (this.disposed) return;
        }
        return;
      }
      // The child count changed at this position: replace the content in one step.
      this.clearChildren();
      const slots: ContentSlot[] = (this.slots = []);
      this.kind = CHILD_FIXED;
      try {
        for (const item of items) {
          const slot = new ContentSlot(node, null, this.report, this.settlement);
          slots.push(slot);
          slot.set(item);
        }
      } catch (error) {
        this.clearChildren();
        throw error;
      }
      return;
    }
    if (isContent(value) || Array.isArray(value) || this.kind === CHILD_SINGLE) {
      if (this.kind !== CHILD_SINGLE) {
        this.clearChildren();
        this.kind = CHILD_SINGLE;
        this.slot = new ContentSlot(node, null, this.report, this.settlement, source, true);
      }
      this.slot!.set(value);
      return;
    }
    if (value != null && typeof value === 'object')
      throw new Error(foreignContent(value) ? foreignContentMessage : unsupportedContent);
    const next = value == null || typeof value === 'boolean' ? '' : scalar(value);
    if (this.kind === CHILD_TEXT) {
      if (this.textNode!.data !== next) this.textNode!.data = next;
      return;
    }
    if (next === '' && this.kind === CHILD_NONE) return;
    this.clearChildren();
    if (next === '') return;
    this.textNode = ownerDocument(node).createTextNode(next);
    node.appendChild(this.textNode);
    this.kind = CHILD_TEXT;
  }
  private clearChildren() {
    if (this.kind === CHILD_NONE) return;
    this.kind = CHILD_NONE;
    const slots = this.slots;
    const slot = this.slot;
    this.slots = this.slot = this.textNode = undefined;
    if (slots || slot)
      detached(() => {
        let errors: unknown[] | undefined;
        const stop = (item: ContentSlot) => {
          try {
            item.dispose();
          } catch (error) {
            (errors ??= []).push(error);
          }
        };
        if (slots) for (let i = 0; i < slots.length; i++) stop(slots[i]!);
        else stop(slot!);
        if (errors) reportSafely(this.report, new AggregateError(errors, 'UI work failed'));
      });
    this.node.replaceChildren();
  }
}

// Compiler hint for a capture used only in strict comparisons, record lookups, or Set.has with one row field.
// A null field means the inline identity already reads that exact property.
// false compares the item itself, including repeated values with distinct keys.
type RowComparison =
  | readonly [capture: number, field: string | null | false, ...otherItems: number[]]
  | readonly [kind: 'record' | 'set', capture: number, field: string | null | false];
type ListValue<A> = {
  readonly comparison: RowComparison | undefined;
  readonly rows: Rows<A> | readonly A[];
  readonly render: (item: A, index: number) => JSX.Element;
  /** The values an inline callback captures, recorded by the compiler. */
  readonly captured: readonly unknown[] | undefined;
  readonly indexUsed: boolean;
};
const listDefinition = contentDefinition<ListValue<unknown>>((scope, parent, before) =>
  keyedRows(
    scope,
    parent,
    before,
    () => scope.value.rows,
    // A callback is new on every render; the values it captures say whether it changed.
    () => scope.value.captured ?? [scope.value.render],
    // A render callback that never reads its index is not rerun when rows shift.
    () => scope.value.indexUsed,
    (item, index, fragment) => {
      // The explicit list operation owns callback evaluation and keyed row lifetimes.
      const row = new ListRow(scope, item, index, fragment);
      row.set(scope.value.render(item, index));
      return row;
    },
    () => scope.value.comparison,
  ),
);
type Scalar = string | number | bigint | boolean | null | undefined;
/**
 * Render rows with stable identity. Pass `entities(rows)` or a collection's rows, or the array
 * with an inline identity: `list(rows, (row) => row.id, render)`. A plain array of scalars is
 * keyed by value, with repeated values told apart by their occurrence.
 */
export function list<A>(
  rows: Rows<A>,
  render: (item: A, index: number) => JSX.Element,
): JSX.Element;
export function list<A extends Scalar>(
  rows: readonly A[],
  render: (item: A, index: number) => JSX.Element,
): JSX.Element;
export function list<A>(
  rows: readonly A[],
  identity: (item: A, index: number) => Identity,
  render: (item: A, index: number) => JSX.Element,
): JSX.Element;
export function list<A>(
  rows: Rows<A> | readonly A[],
  second: ((item: A, index: number) => JSX.Element) | ((item: A, index: number) => Identity),
  third?: ((item: A, index: number) => JSX.Element) | readonly unknown[],
  fourth?: readonly unknown[] | boolean,
  fifth?: boolean | RowComparison,
  sixth?: RowComparison,
): JSX.Element {
  // The optional trailing hint keeps captures compatible with earlier runtimes.
  if (typeof third === 'function')
    return new SlotPlacement(listDefinition, {
      rows: keyed(rows as readonly A[], second as (item: A, index: number) => Identity),
      render: third,
      captured: fourth,
      indexUsed: fifth ?? true,
      comparison: sixth,
    });
  return new SlotPlacement(listDefinition, {
    rows,
    render: second as (item: A, index: number) => JSX.Element,
    captured: third,
    indexUsed: typeof fourth === 'boolean' ? fourth : true,
    comparison: fifth,
  });
}

type Observation = {
  source: Source<unknown>;
  select?: ((value: unknown) => unknown) | undefined;
  equals?: ((previous: unknown, next: unknown) => boolean) | undefined;
  render: (value: unknown) => JSX.Element;
  captures: readonly unknown[] | null;
};
const observationDefinition = contentDefinition<Observation>((scope, parent, before) => {
  let unsubscribe = () => {};
  let source = scope.value.source;
  const project = (obs: Observation, raw: unknown) => (obs.select ? obs.select(raw) : raw);
  let rawValue = source.model();
  let value = project(scope.value, rawValue);
  let lastCaptures = scope.value.captures;
  let lastRender = scope.value.render;
  let lastSelect = scope.value.select;
  let failed = false;
  const slot = new ContentSlot(parent, before, scope.report, scope.settlement);
  scope.cleanups.push(
    () => slot.dispose(),
    () => unsubscribe(),
  );
  const apply = (nextRaw: unknown, nextValue: unknown, obs: Observation) => {
    if (scope.disposed) return;
    commitDepth++;
    try {
      slot.set(obs.render(nextValue));
      rawValue = nextRaw;
      value = nextValue;
      lastCaptures = obs.captures;
      lastRender = obs.render;
      lastSelect = obs.select;
      failed = false;
    } catch (error) {
      failed = true;
      reportSafely(scope.report, error);
    } finally {
      if (--commitDepth === 0 && !drainingCommits && controlCommits.size) drainControlCommits();
    }
  };
  slot.set(lastRender(value));
  const sync = (nextRaw: unknown, forceSourceChange = false) => {
    const obs = scope.value;
    const capturesSame =
      obs.captures && lastCaptures
        ? equal(lastCaptures, obs.captures)
        : Object.is(lastRender, obs.render) && Object.is(lastSelect, obs.select);
    if (!failed && !forceSourceChange && Object.is(rawValue, nextRaw) && capturesSame) return;
    let nextValue: unknown;
    try {
      nextValue = project(obs, nextRaw);
    } catch (error) {
      failed = true;
      reportSafely(scope.report, error);
      return;
    }
    const eq = obs.equals ?? Object.is;
    if (!failed && !forceSourceChange && eq(value, nextValue) && capturesSame) {
      rawValue = nextRaw;
      return;
    }
    apply(nextRaw, nextValue, obs);
  };
  const connect = (changedSource: boolean) => {
    if (scope.disposed) return;
    const current = source;
    const release = current.subscribe((published) => {
      if (scope.disposed || source !== current) return;
      afterDom(() => {
        if (scope.disposed || source !== current) return;
        if (profiling)
          profileCall('mounted source', 'publication', 'source notification', () =>
            sync(published),
          );
        else sync(published);
      });
    });
    if (scope.disposed || source !== current) release();
    else {
      unsubscribe = release;
      const latest = current.model();
      if (changedSource || !Object.is(latest, rawValue)) sync(latest, changedSource);
    }
  };
  connect(false);
  scope.jobs.push(() => {
    if (source !== scope.value.source) {
      unsubscribe();
      unsubscribe = () => {};
      source = scope.value.source;
      connect(true);
    } else sync(source.model());
  });
  return slot;
});

/** Render a declared source (or an inline projection of it) in its own subscribed region. */
export function observe<A>(source: Source<A>, render: (value: A) => JSX.Element): JSX.Element;
export function observe<A, B>(
  source: Source<A>,
  select: (value: A) => B,
  render: (value: B) => JSX.Element,
  equals?: (previous: B, next: B) => boolean,
): JSX.Element;
export function observe<A, B = A>(
  source: Source<A>,
  second: ((value: A) => JSX.Element) | ((value: A) => B),
  third?: ((value: B) => JSX.Element) | readonly unknown[] | null,
  fourth?: ((previous: B, next: B) => boolean) | readonly unknown[] | null,
  fifth?: readonly unknown[] | null,
): JSX.Element {
  if (typeof third === 'function') {
    const equals = typeof fourth === 'function' ? fourth : undefined;
    const captures = (equals ? fifth : (fourth as readonly unknown[] | null)) ?? null;
    return new SlotPlacement(observationDefinition, {
      source,
      select: second as (value: unknown) => unknown,
      equals: equals as ((previous: unknown, next: unknown) => boolean) | undefined,
      render: third as (value: unknown) => JSX.Element,
      captures,
    });
  }
  return new SlotPlacement(observationDefinition, {
    source,
    render: second as (value: unknown) => JSX.Element,
    captures: (third as readonly unknown[] | null | undefined) ?? null,
  });
}
export interface PortalProps {
  readonly children?: JSX.Element;
  readonly mount?: Element | undefined;
}
/** Owned content in an element target, defaulting to the document body. */
export const Portal: View<PortalProps, never> = /* @__PURE__ */ compiled((scope, parent) => {
  portal(
    scope,
    (child, parent, before) => {
      text(
        child,
        parent,
        before,
        () => [child.value.children],
        () => child.value.children,
      );
    },
    () => scope.value.mount,
    ownerDocument(parent),
  );
});

function markers(parent: Node, before: Node | null) {
  const document = ownerDocument(parent);
  const start = document.createComment('');
  const end = document.createComment('');
  parent.insertBefore(start, before);
  parent.insertBefore(end, before);
  return { start, end };
}
// While an ancestor removes a whole DOM range, nested content skips its own node removal and
// listener removal: the nodes leave the document together and are released with it.
let detaching = false;
function detached(work: () => void) {
  const outer = detaching;
  detaching = true;
  try {
    work();
  } finally {
    detaching = outer;
  }
}
function remove(start: Node, end: Node) {
  let node: Node | null = start;
  while (node) {
    const next: Node | null = node.nextSibling;
    node.parentNode?.removeChild(node);
    if (node === end) break;
    node = next;
  }
}
function clear(start: Node, end: Node) {
  while (start.nextSibling && start.nextSibling !== end)
    start.parentNode!.removeChild(start.nextSibling);
}

/** Keep the longest ordered run mounted in place; only insert/move the other rows. */
function stationaryIndices(order: Int32Array | readonly number[]): Uint8Array {
  const len = order.length;
  const tails = new Int32Array(len);
  const previous = new Int32Array(len);
  let tailLen = 0;
  for (let index = 0; index < len; index++) {
    const val = order[index]!;
    if (val < 0) continue;
    let low = 0;
    let high = tailLen;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (order[tails[middle]!]! < val) low = middle + 1;
      else high = middle;
    }
    previous[index] = low ? tails[low - 1]! : -1;
    tails[low] = index;
    if (low === tailLen) tailLen++;
  }
  const result = new Uint8Array(len);
  for (let index = tailLen ? tails[tailLen - 1]! : -1; index >= 0; index = previous[index]!)
    result[index] = 1;
  return result;
}
const svgNamespace = 'http://www.w3.org/2000/svg';
// Detached regions must retain the insertion context, including foreignObject's
// switch back to HTML. Weak keys do not retain completed build fragments.
const fragmentSvg = new WeakMap<Node, boolean>();
function svgChildren(parent: Node): boolean {
  // Only detached build fragments carry a recorded context; elements answer for themselves.
  if (parent.nodeType === 11) return fragmentSvg.get(parent) ?? false;
  return (
    parent.nodeType === 1 &&
    (parent as Element).namespaceURI === svgNamespace &&
    (parent as Element).localName !== 'foreignObject'
  );
}
function buildFragment(parent: Node): DocumentFragment {
  const fragment = ownerDocument(parent).createDocumentFragment();
  fragmentSvg.set(fragment, svgChildren(parent));
  return fragment;
}

export interface MountOptions<R = never> {
  readonly onError?: ReportError;
  readonly context?: Context.Context<R>;
}
export interface Mounted {
  readonly dispose: () => void;
  /** Remove the view and wait for its owned cleanup, including async finalizers. */
  readonly close: () => Effect.Effect<void>;
}
/** A program or any source with a `send`: the view's messages go to it. */
export function mount<M, E, R = never>(
  parent: Node,
  definition: View<M, E>,
  source: Source<M> & { readonly send: Send<E> },
  options?: MountOptions<R>,
): Mounted;
export function mount<M, R = never>(
  parent: Node,
  definition: View<M, never>,
  source: Source<M>,
  options?: MountOptions<R>,
): Mounted;
/** Fixed input, such as `{}` for a root that takes no props. */
export function mount<M, R = never>(
  parent: Node,
  definition: View<M, never>,
  props: M,
  options?: MountOptions<R>,
): Mounted;
export function mount<M, E, R = never>(
  parent: Node,
  definition: View<M, E>,
  input: unknown,
  options: MountOptions<R> = {},
): Mounted {
  const settlement = new Settlement(
    options.context ? (uiRuntime(options.context) as never) : undefined,
  );
  return mountViewWithSettlement(
    parent,
    definition,
    mountSource(input) as Source<M>,
    { ...options, send: mountSend<E>(input) },
    settlement,
  );
}
/** The dispatcher of a source that accepts messages, such as a program. Internal. */
export const mountSend = <E>(input: unknown): Send<E> =>
  (isSource(input) && (input as { send?: Send<E> }).send) || (unboundSend as Send<E>);

/** Internal mounting boundary. Its owner retains completion accounting if construction fails. */
export function mountViewWithSettlement<M, E>(
  parent: Node,
  definition: View<M, E>,
  source: Source<M>,
  options: { readonly send: Send<E>; readonly onError?: ReportError },
  settlement: Settlement,
): Mounted {
  return commitDom(() => {
    const initial = source.model();
    const { start, end } = markers(parent, null);
    const scope = new Scope(initial, options.send, options.onError, settlement);
    const undelegate = delegationHost(parent);
    let unsubscribe = () => {};
    let ready = false;
    let latest = scope.value;
    const cleanup = () =>
      runAll(
        [unsubscribe, () => detached(() => scope.dispose()), () => remove(start, end), undelegate],
        scope.report,
      );
    try {
      unsubscribe = source.subscribe((model) => {
        latest = model;
        if (ready) scope.publish(model);
      });
      const fragment = buildFragment(parent);
      definition.build(scope as unknown as Scope<M, E>, fragment, null);
      parent.insertBefore(fragment, end);
      ready = true;
      if (!Object.is(latest, scope.value)) scope.set(latest);
    } catch (error) {
      settlement.exit = Exit.die(error);
      cleanup();
      throw error;
    }
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      const finish = settlement.begin();
      try {
        cleanup();
      } finally {
        finish();
      }
    };
    return {
      dispose,
      close: () =>
        Effect.suspend(() => {
          dispose();
          return scope.settlement.wait();
        }),
    };
  });
}
function wordSet(words: string) {
  return new Set(words.split(' '));
}
let classTokens: WeakMap<Element, Set<string>> | undefined;
function applyClassList(element: Element, value: unknown) {
  const tokens = (value ?? {}) as Record<string, boolean>;
  const next = new Set<string>();
  for (const [classes, enabled] of Object.entries(tokens))
    for (const token of classes.split(/\s+/u).filter(Boolean)) if (enabled) next.add(token);
  const map = (classTokens ??= new WeakMap());
  const existing = map.get(element);
  if (existing) for (const token of existing) if (!next.has(token)) element.classList.remove(token);
  for (const token of next) if (!element.classList.contains(token)) element.classList.add(token);
  map.set(element, next);
}
function restoreClassList(element: Element) {
  const tokens = classTokens?.get(element);
  if (tokens)
    for (const token of tokens)
      if (!element.classList.contains(token)) element.classList.add(token);
}
// CSS properties whose numbers are not lengths. Every other numeric style value gets `px`.
let unitlessStyles: Set<string> | undefined;
function styleValue(property: string, value: unknown): string {
  if (typeof value === 'number' && value !== 0 && !property.startsWith('--')) {
    const name = property.includes('-')
      ? property.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase())
      : property;
    unitlessStyles ??= wordSet(
      'animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth boxFlex boxFlexGroup boxOrdinalGroup columnCount columns flex flexGrow flexPositive flexShrink flexNegative flexOrder gridArea gridRow gridRowEnd gridRowSpan gridRowStart gridColumn gridColumnEnd gridColumnSpan gridColumnStart fontWeight lineClamp lineHeight opacity order orphans scale tabSize widows zIndex zoom fillOpacity floodOpacity stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth',
    );
    if (!unitlessStyles.has(name)) return `${value}px`;
  }
  return scalar(value);
}
const [attrAliases, attrProperties] = /* @__PURE__ */ (() => {
  const props: Record<string, string> = {};
  const aliases: Record<string, string> = {
    htmlFor: 'for',
    htmlfor: 'for',
    acceptCharset: 'accept-charset',
    acceptcharset: 'accept-charset',
    httpEquiv: 'http-equiv',
    httpequiv: 'http-equiv',
    classname: 'class',
  };
  for (const prop of 'tabIndex contentEditable autoFocus autoPlay'.split(' '))
    aliases[prop] = prop.toLowerCase();
  for (const prop of 'readOnly playsInline allowFullscreen formNoValidate isMap itemScope noModule noValidate disablePictureInPicture disableRemotePlayback'.split(
    ' ',
  )) {
    const low = prop.toLowerCase();
    aliases[prop] = low;
    props[low] = prop;
  }
  return [aliases, props] as const;
})();
let booleanAttributes: Set<string> | undefined;
let cssPropNames: Map<string, string> | undefined;
function cssProperty(property: string): string {
  const cache = (cssPropNames ??= new Map<string, string>());
  let cached = cache.get(property);
  if (cached === undefined) {
    cached = property.startsWith('--')
      ? property
      : property.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
    cache.set(property, cached);
  }
  return cached;
}
let styleProperties: WeakMap<Element, Set<string>> | undefined;
interface StyleSnapshot {
  readonly keys: readonly string[];
  readonly cssKeys: readonly string[];
  readonly values: unknown[];
  readonly formatted: string[];
  readonly hasShorthand: boolean;
  cssText: string;
}
let styleSnapshots: WeakMap<Element, StyleSnapshot> | undefined;
let styleShorthands: Map<string, boolean> | undefined;
function styleShorthand(element: Element, property: string): boolean {
  if (property.startsWith('--')) return false;
  const cache = (styleShorthands ??= new Map<string, boolean>());
  let shorthand = cache.get(property);
  if (shorthand === undefined) {
    const probe = element.ownerDocument.createElement('div').style;
    probe.setProperty(property, 'initial');
    shorthand = probe.length > 1;
    cache.set(property, shorthand);
  }
  return shorthand;
}
function applyStyleObject(element: Element, record: Record<string, unknown>) {
  const style = (element as HTMLElement).style;
  const snapshots = (styleSnapshots ??= new WeakMap());
  const props = (styleProperties ??= new WeakMap());
  const previous = snapshots.get(element);
  const reset = !previous || previous.cssText !== style.cssText;
  if (!reset) {
    const prevKeys = previous.keys;
    const prevValues = previous.values;
    let count = 0;
    let sameKeys = true;
    let anyChanged = false;
    for (const prop in record) {
      if (!Object.hasOwn(record, prop)) continue;
      if (count >= prevKeys.length || prevKeys[count] !== prop) {
        sameKeys = false;
        break;
      }
      if (!Object.is(prevValues[count], record[prop])) anyChanged = true;
      count++;
    }
    if (sameKeys && count === prevKeys.length) {
      if (!anyChanged) return;
      if (!previous.hasShorthand) {
        const cssKeys = previous.cssKeys;
        const prevFormatted = previous.formatted;
        for (let i = 0; i < count; i++) {
          const raw = record[prevKeys[i]!];
          if (Object.is(prevValues[i], raw)) continue;
          prevValues[i] = raw;
          const nextStr = styleValue(prevKeys[i]!, raw);
          if (nextStr !== prevFormatted[i] || nextStr === '') {
            prevFormatted[i] = nextStr;
            style.setProperty(cssKeys[i]!, nextStr);
          }
        }
        previous.cssText = style.cssText;
        return;
      }
    }
  }
  const keys: string[] = [];
  const cssKeys: string[] = [];
  const values: unknown[] = [];
  const formatted: string[] = [];
  const next = new Set<string>();
  let hasShorthand = false;
  for (const prop in record) {
    if (!Object.hasOwn(record, prop)) continue;
    const raw = record[prop];
    const css = cssProperty(prop);
    const val = styleValue(prop, raw);
    keys.push(prop);
    cssKeys.push(css);
    values.push(raw);
    formatted.push(val);
    next.add(css);
    if (styleShorthand(element, css)) hasShorthand = true;
  }
  // An untracked element may carry the inline style of the template it was cloned from.
  const current = props.get(element) ?? (element.hasAttribute('style') ? Array.from(style) : []);
  for (const property of current) if (!next.has(property)) style.removeProperty(property);
  for (let i = 0; i < keys.length; i++) {
    const property = cssKeys[i]!;
    const val = formatted[i]!;
    if (
      reset ||
      val === '' ||
      styleShorthand(element, property) ||
      style.getPropertyValue(property) !== val ||
      style.getPropertyPriority(property) !== ''
    )
      style.setProperty(property, val);
  }
  props.set(element, next);
  snapshots.set(element, {
    keys,
    cssKeys,
    values,
    formatted,
    hasShorthand,
    cssText: style.cssText,
  });
}
function resetStyleObject(element: Element, value: unknown) {
  styleSnapshots?.delete(element);
  if (value == null) styleProperties?.delete(element);
  else if ('style' in element)
    (styleProperties ??= new WeakMap()).set(
      element,
      new Set(Array.from(element.style as CSSStyleDeclaration)),
    );
}
let activeStyle: typeof applyStyleObject | undefined;
let activeResetStyle: typeof resetStyleObject | undefined;
let activeClassList: typeof applyClassList | undefined;
let activeRestoreClassList: typeof restoreClassList | undefined;
export type DomFeature = () => void;
function enableFeatures(features: DomFeature | readonly DomFeature[]) {
  if (typeof features === 'function') features();
  else for (let i = 0; i < features.length; i++) features[i]!();
}
export function styleObjects() {
  activeStyle = applyStyleObject;
  activeResetStyle = resetStyleObject;
}
export function classLists() {
  activeClassList = applyClassList;
  activeRestoreClassList = restoreClassList;
}
/** Cloning copies CSS declarations but not the reconciliation metadata of the template. */
function scalar(value: unknown, element?: Element, name?: string): string {
  if (plain(value)) return value == null ? '' : String(value);
  throw new Error(
    `DOM values must be scalar${element ? ` for <${element.localName}> attribute "${name}"` : ''}. Render objects as compiled child views or domain collections.`,
  );
}
/** `fresh` marks a cloned element with no attributes yet: nothing to compare or remove. */
function setAttr(element: Element, name: string, value: unknown, fresh = false) {
  if (fresh && value == null) return;
  const key = attrAliases[name] ?? name;
  if (typeof value === 'string') {
    if (key === 'class') {
      if (element.namespaceURI !== svgNamespace) {
        if (fresh || element.className !== value) element.className = value;
      } else if (fresh || element.getAttribute('class') !== value) {
        element.setAttribute('class', value);
      }
      if (!fresh) activeRestoreClassList?.(element);
      return;
    }
    if (name === 'value' && 'value' in element && element.localName !== 'option') {
      if (element.value !== value) element.value = value;
      return;
    }
    if (name !== 'classList') {
      if (fresh || element.getAttribute(key) !== value) element.setAttribute(key, value);
      if (name === 'style') activeResetStyle?.(element, value);
      return;
    }
  }
  if (typeof value === 'boolean' && key === 'translate') value = value ? 'yes' : 'no';
  if (name === 'classList') {
    activeClassList?.(element, value);
  } else if (name === 'style' && value != null && typeof value === 'object' && 'style' in element) {
    activeStyle?.(element, value as Record<string, unknown>);
  } else if (name === 'value' && 'value' in element && element.localName !== 'option') {
    // An <option> gets its value as an attribute: before its text child exists its value property reads "", so a
    // property write of "" would be skipped and the option would later fall back to its text.
    const next = scalar(value, element, name);
    if (element.value !== next) element.value = next;
  } else if (
    (typeof value === 'boolean' || value == null) &&
    (booleanAttributes ??= wordSet(
      'allowfullscreen async autofocus autoplay capture checked controls default defer disabled disablepictureinpicture disableremoteplayback download formnovalidate hidden inert ismap itemscope loop multiple muted nomodule novalidate open playsinline readonly required reversed selected',
    )).has(key)
  ) {
    element.toggleAttribute(key, Boolean(value));
    const property = attrProperties[key] ?? key;
    if (typeof Reflect.get(element, property) === 'boolean')
      Reflect.set(element, property, Boolean(value));
  } else if (
    value == null ||
    (value === false &&
      key !== 'contenteditable' &&
      key !== 'draggable' &&
      key !== 'spellcheck' &&
      !name.startsWith('aria-') &&
      !name.startsWith('data-'))
  ) {
    element.removeAttribute(key);
  } else {
    const next = scalar(value, element, name);
    if (fresh || element.getAttribute(key) !== next) element.setAttribute(key, next);
  }
  if (key === 'class' && !fresh) activeRestoreClassList?.(element);
  if (name === 'style' && (value == null || typeof value !== 'object'))
    activeResetStyle?.(element, value);
}
export function attribute(element: Element, name: string, value: unknown, fresh = false) {
  styleObjects();
  classLists();
  setAttr(element, name, value, fresh);
}

const controlConstraints = /* @__PURE__ */ wordSet(
  'type min max step multiple maxlength maxLength',
);
const isEvent = (name: string) => {
  if (name.length < 3 || name.charCodeAt(0) !== 111 || name.charCodeAt(1) !== 110) return false;
  const third = name.charCodeAt(2);
  return (third >= 65 && third <= 90) || third === 58;
};
/** A controlled element's edit tracking, reached from the mount root's capture listeners. */
export interface ControlDriver {
  readonly bind: typeof bindControl;
  readonly attachHost: (host: Node) => void;
  readonly detachHost: (host: Node) => void;
  readonly handled: (target: EventTarget, type: string, event: Event) => void;
}
let activeControls: ControlDriver | undefined;
function enableControls(driver: ControlDriver) {
  if (activeControls) return;
  activeControls = driver;
  for (const host of delegationHosts.keys()) driver.attachHost(host);
}
interface ControlState {
  handled(type: string, event: Event): void;
  edit(event: Event): void;
  reset(event: Event): void;
  start(): void;
  end(): void;
}
let controlStateCount = 0;
let controlStates: WeakMap<EventTarget, Set<ControlState>> | undefined;
const controlEvents = ['input', 'compositionstart', 'compositionend'] as const;
// Nested roots see the same event; its control state is updated once.
let controlDispatched: WeakSet<Event> | undefined;
function dispatchControl(event: Event) {
  const seen = (controlDispatched ??= new WeakSet());
  if (seen.has(event)) return;
  seen.add(event);
  if (!controlStates) return;
  if (event.type === 'reset') {
    const form = event.target as HTMLFormElement | null;
    if (form?.nodeName === 'FORM')
      for (const element of form.elements) {
        for (const state of controlStates.get(element) ?? []) state.reset(event);
        // Options are not form elements; a multiple select keeps its selection on them.
        if (element instanceof HTMLSelectElement)
          for (const option of element.options)
            for (const state of controlStates.get(option) ?? []) state.reset(event);
      }
    return;
  }
  const states = event.target && controlStates.get(event.target);
  if (!states) return;
  for (const state of states) {
    if (event.type === 'input') state.edit(event);
    else if (event.type === 'compositionstart') state.start();
    else state.end();
  }
}
// Reset can target a form outside a mount whose controls use the native `form` attribute.
let resetDocuments: WeakMap<Document, number> | undefined;
function attachControlHost(host: Node) {
  const docs = (resetDocuments ??= new WeakMap());
  const document = host.ownerDocument ?? (host as Document);
  const resets = docs.get(document) ?? 0;
  docs.set(document, resets + 1);
  if (!resets) document.addEventListener('reset', dispatchControl, true);
  // Native reset does not cross a shadow boundary.
  host.addEventListener('reset', dispatchControl, true);
  for (const type of controlEvents) host.addEventListener(type, dispatchControl, true);
}
function detachControlHost(host: Node) {
  const docs = resetDocuments;
  if (docs) {
    const document = host.ownerDocument ?? (host as Document);
    const resets = (docs.get(document) ?? 1) - 1;
    if (resets) docs.set(document, resets);
    else {
      docs.delete(document);
      document.removeEventListener('reset', dispatchControl, true);
    }
  }
  host.removeEventListener('reset', dispatchControl, true);
  for (const type of controlEvents) host.removeEventListener(type, dispatchControl, true);
}
function controlHandled(target: EventTarget, type: string, event: Event) {
  if (controlStateCount > 0 && controlStates) {
    const states = controlStates.get(target);
    if (states) for (const state of states) state.handled(type, event);
  }
}

/** Handled edits can change a control even when dispatch publishes no new model. */
export function bindControl<M, E>(
  scope: Scope<M, E>,
  element: Element,
  name: string,
  dependencies: Dependencies,
  read: () => unknown,
  source?: BindingLocation,
) {
  let composing = false;
  let deferred = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let resetPending: ReturnType<typeof setTimeout> | undefined;
  const select = element.tagName === 'SELECT' && name === 'value';
  const write = () => {
    if (scope.disposed) return;
    try {
      if (composing) deferred = true;
      else setAttr(element, name, read());
    } catch (error) {
      reportSafely(scope.report, error);
    }
  };
  const apply = () => {
    if (select) afterDom(write);
    else write();
  };
  let initialized = false;
  let published: unknown;
  scope.watch(
    dependencies,
    () => {
      const next = read();
      // A coarse dependency can change while this field's published value stays equal.
      // Preserve unfinished blur drafts; handled edits still restore through apply below.
      if (!initialized || !Object.is(published, next)) {
        initialized = true;
        published = next;
        apply();
      }
    },
    source,
  );
  // Changed constraints republish an equal value; see bindAttributes.
  if (!select) scope.jobs.push(apply);
  if (select) {
    // The selected value may stay equal while its options change on this publication.
    scope.jobs.push(apply);
    // Options may also belong to a separately updating component or a DOM host.
    // Observe only option-affecting mutations; setting selectedness does not mutate attributes.
    const observer = new MutationObserver(apply);
    observer.observe(element, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['value', 'selected', 'disabled'],
    });
    scope.cleanups.push(() => {
      observer.disconnect();
      controlCommits.delete(write);
    });
  }
  const restore = () => {
    if (composing) {
      deferred = true;
      return;
    }
    if (pending !== undefined || scope.disposed) return;
    // Native dispatch may run microtasks between listeners. A task waits for all
    // handlers (including ancestors) before restoring the latest model value.
    pending = setTimeout(() => {
      pending = undefined;
      // An edit nobody handled arrived after this restore was scheduled: it is an
      // unfinished draft, and writing the model value now would erase it.
      handledClick = false;
      if (edited) {
        edited = false;
        return;
      }
      if (!scope.disposed) {
        try {
          apply();
        } catch (error) {
          reportSafely(scope.report, error);
        }
      }
    }, 0);
  };
  // The edit a pending restore answers, and whether a later unhandled edit superseded it.
  let handledEdit: Event | undefined;
  let handledClick = false;
  let edited = false;
  const edit = (event: Event) => {
    // A checkbox reports its handled click as an input event next; that is the same edit.
    if (handledClick) {
      handledClick = false;
      handledEdit = event;
      return;
    }
    if (pending !== undefined && handledEdit !== event) edited = true;
  };
  const start = () => {
    composing = true;
  };
  const end = () => {
    composing = false;
    if (deferred) {
      deferred = false;
      restore();
    }
  };
  const handled = (type: string, event: Event) => {
    // Clicking a text control must not commit its unfinished blur draft.
    if (type === 'click' && name !== 'checked') return;
    if (type === 'input' || type === 'change') {
      // This edit was handled, so the model value is its answer.
      handledEdit = event;
      edited = false;
    } else if (type === 'click') handledClick = true;
    restore();
  };
  const resets: Event[] = [];
  const reset = (event: Event) => {
    resets.push(event);
    if (resetPending !== undefined) return;
    // Reset's native default action runs after dispatch, and application reset handlers
    // can publish a new model or cancel each event independently. Restore the bound property
    // if any coalesced reset completes its default action.
    resetPending = setTimeout(() => {
      resetPending = undefined;
      const completed = resets.some((resetEvent) => !resetEvent.defaultPrevented);
      resets.length = 0;
      if (completed && !scope.disposed) {
        composing = false;
        deferred = false;
        apply();
      }
    }, 0);
  };
  const state: ControlState = { handled, edit, reset, start, end };
  const map = (controlStates ??= new WeakMap());
  let states = map.get(element);
  if (!states) map.set(element, (states = new Set()));
  states.add(state);
  controlStateCount++;
  scope.cleanups.push(() => {
    clearTimeout(pending);
    clearTimeout(resetPending);
    if (states.delete(state)) controlStateCount--;
    if (!states.size) map.delete(element);
  });
}
const controlDriver: ControlDriver = {
  bind: bindControl,
  attachHost: attachControlHost,
  detachHost: detachControlHost,
  handled: controlHandled,
};
export function controls() {
  enableControls(controlDriver);
}

const unsupportedContent =
  'Unsupported JSX content. Use compiled views or slots for markup, collections for entities, and an owned DOM host for native nodes.';
const unset = Symbol('unset');
/**
 * One position that renders any JSX value. Text is a single text node and mounted content is
 * its own nodes; no placeholder or marker is added. A position that is currently empty keeps
 * an empty text node as its anchor, unless it is the only content of its element.
 */
class ContentSlot implements ContentRange {
  disposed = false;
  private node: Text | undefined;
  private content: { definition: ContentDefinition; mounted: MountedContent } | undefined;
  private last: unknown = unset;
  constructor(
    private parent: Node | undefined,
    private before: Node | null,
    private readonly report: ReportError,
    private readonly settlement: Settlement,
    private readonly source?: BindingLocation,
    /** The slot is the whole content of `parent`, so an empty slot needs no anchor. */
    private readonly container = false,
  ) {}
  /** A slot whose position is an existing text node (`value` is `unset` when uninitialized). */
  static ofText(
    node: Text,
    value: unknown,
    report: ReportError,
    settlement: Settlement,
    source?: BindingLocation,
  ): ContentSlot {
    const slot = new ContentSlot(undefined, null, report, settlement, source);
    slot.node = node;
    slot.last = value;
    return slot;
  }
  /** A slot already showing `placement` through `mounted`; `container` is its sole parent. */
  static holding(
    container: Node | undefined,
    placement: ContentValue,
    mounted: MountedContent,
    report: ReportError,
    settlement: Settlement,
  ): ContentSlot {
    const slot = new ContentSlot(container, null, report, settlement, undefined, !!container);
    slot.content = { definition: placement.definition, mounted };
    slot.last = placement;
    return slot;
  }
  get start(): Node {
    return this.content ? this.content.mounted.start : this.node!;
  }
  get end(): Node {
    return this.content ? this.content.mounted.end : this.node!;
  }
  set(value: unknown) {
    if (this.disposed || Object.is(this.last, value)) return;
    try {
      this.apply(value);
      this.last = value;
    } catch (error) {
      // The next publication renders this position again, even with an equal value.
      this.last = unset;
      throw locate(error, this.source);
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.content?.mounted.dispose();
  }
  /** Dispose the slot and take its nodes out of the document. */
  discard() {
    const first = this.content ? this.content.mounted.start : this.node;
    const last = this.content ? this.content.mounted.end : this.node;
    detached(() => this.dispose());
    if (first && last) remove(first, last);
  }
  private placeText(parent: Node, before: Node | null, data: string) {
    this.node = ownerDocument(parent).createTextNode(data);
    parent.insertBefore(this.node, before);
    if (!this.container) this.parent = undefined;
  }
  private apply(input: unknown) {
    let value = input;
    if (Array.isArray(value)) {
      validateContent(value);
      const previous = this.content;
      if (previous?.definition === arrayContent) {
        previous.mounted.set(value);
        return;
      }
      value = new SlotPlacement(arrayContent, value);
    }
    if (isContent(value)) {
      const previous = this.content;
      if (previous?.definition === value.definition) {
        previous.mounted.set(value.value);
        return;
      }
      let parent: Node;
      let before: Node | null;
      if (previous) {
        const first = previous.mounted.start;
        const last = previous.mounted.end;
        parent = last.parentNode!;
        before = last.nextSibling;
        this.content = undefined;
        previous.mounted.dispose();
        // While an ancestor is detaching, content leaves its nodes for the ancestor to remove.
        if (first.parentNode === parent) remove(first, last);
        if (this.disposed) return;
      } else if (this.node) {
        parent = this.node.parentNode!;
        before = this.node;
      } else {
        parent = this.parent!;
        before = this.before;
      }
      let mounted: MountedContent;
      try {
        mounted = value.definition.mount(
          parent,
          before,
          value.value,
          locatedReport(this.report, this.source),
          this.settlement,
        );
      } catch (error) {
        // Keep an anchor so this position can render again.
        if (!this.node && !this.container) this.placeText(parent, before, '');
        throw error;
      }
      if (this.disposed) {
        mounted.dispose();
        return;
      }
      this.content = { definition: value.definition, mounted };
      if (this.node) {
        this.node.remove();
        this.node = undefined;
      }
      if (!this.container) this.parent = undefined;
      return;
    }
    if (value != null && typeof value === 'object')
      throw new Error(foreignContent(value) ? foreignContentMessage : unsupportedContent);
    const next = value == null || typeof value === 'boolean' ? '' : scalar(value);
    const previous = this.content;
    if (previous) {
      const first = previous.mounted.start;
      const last = previous.mounted.end;
      const parent = last.parentNode!;
      this.content = undefined;
      if (!(this.container && next === '')) this.placeText(parent, last.nextSibling, next);
      previous.mounted.dispose();
      if (first.parentNode === parent) remove(first, last);
      return;
    }
    if (this.node) {
      if (this.node.data !== next) this.node.data = next;
      return;
    }
    if (this.container && next === '') return;
    this.placeText(this.parent!, this.before, next);
  }
}
/** One row of `list`: the content slot rendered by the list's current callback. */
class ListRow<A> extends ContentSlot implements Row<A> {
  readonly range: ContentRange = this;
  constructor(
    private readonly owner: Scope<ListValue<A>, never>,
    public item: A,
    public index: number,
    fragment: DocumentFragment,
  ) {
    super(fragment, null, owner.report, owner.settlement);
  }
  update(item: A, index: number) {
    this.item = item;
    this.index = index;
    try {
      this.set(this.owner.value.render(item, index));
    } catch (error) {
      reportSafely(this.owner.report, error);
    }
  }
}

/** Render a JSX value at one position and keep it current; returns the position's range. */
export function text<M, E>(
  scope: Scope<M, E>,
  parent: Node,
  before: Node | null,
  dependencies: Dependencies,
  read: () => JSX.Element,
  source?: BindingLocation,
): ContentRange {
  const slot = new ContentSlot(parent, before, scope.report, scope.settlement, source);
  scope.cleanups.push(() => slot.dispose());
  scope.watch(dependencies, () => slot.set(read()), source);
  return slot;
}
function validateContent(value: readonly unknown[], active?: Set<readonly unknown[]>) {
  for (let i = 0; i < value.length; i++) {
    const child = value[i];
    if (child == null) continue;
    const type = typeof child;
    if (type === 'string' || type === 'number' || type === 'boolean') continue;
    if (Array.isArray(child)) {
      if (!active) {
        active = new Set();
        active.add(value);
      }
      if (active.has(child)) throw new TypeError('JSX content arrays cannot contain cycles.');
      active.add(child);
      validateContent(child, active);
      active.delete(child);
    } else if (!isContent(child)) {
      throw new TypeError(foreignContent(child) ? foreignContentMessage : unsupportedContent);
    }
  }
}

const arrayContent: ContentDefinition = {
  mount: (parent, before, value, report, settlement) =>
    mountArray(parent, before, value as readonly JSX.Element[], report, settlement),
};

/** Runtime content arrays are positional; domain lists retain the explicit collection contract. */
function mountArray(
  parent: Node,
  before: Node | null,
  initial: readonly JSX.Element[],
  report: ReportError,
  settlement: Settlement,
): MountedContent {
  // An empty array still needs a position; one marker ends the array's range.
  const end = ownerDocument(parent).createComment('');
  parent.insertBefore(end, before);
  const cells: ContentSlot[] = [];
  let disposed = false;
  const set = (input: unknown) => {
    if (disposed) return;
    const values = input as readonly JSX.Element[];
    while (cells.length > values.length) {
      cells.pop()!.discard();
      if (disposed) return;
    }
    // New cells are built detached: their setup may remove this array before they are placed.
    let fragment: DocumentFragment | undefined;
    try {
      for (let index = 0; index < values.length; index++) {
        const cell = cells[index];
        if (cell) {
          try {
            cell.set(values[index]);
          } catch (error) {
            reportSafely(report, error);
          }
          if (disposed) return;
          continue;
        }
        fragment ??= buildFragment(end.parentNode ?? parent);
        const created = new ContentSlot(fragment, null, report, settlement);
        try {
          created.set(values[index]);
        } catch (error) {
          created.discard();
          throw error;
        }
        if (disposed) {
          created.discard();
          return;
        }
        cells.push(created);
      }
    } finally {
      if (fragment?.firstChild && !disposed && end.parentNode)
        end.parentNode.insertBefore(fragment, end);
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const removedByAncestor = detaching;
    for (const cell of cells.splice(0)) cell.discard();
    if (!removedByAncestor) end.remove();
  };
  try {
    set(initial);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    get start() {
      return cells.length ? cells[0]!.start : end;
    },
    end,
    set,
    dispose,
  };
}

const restoringEvents = /* @__PURE__ */ wordSet('input change blur focusout click');
/** The DOM event type and phase an event attribute names. */
function eventTarget(name: string): readonly [type: string, capture: boolean] {
  // `on:exactName` listens for a custom event with that exact name and case.
  const custom = name.startsWith('on:');
  const capture =
    !custom &&
    name.endsWith('Capture') &&
    name !== 'onGotPointerCapture' &&
    name !== 'onLostPointerCapture';
  const nativeName = name.slice(custom ? 3 : 2, capture ? -7 : undefined);
  return [
    custom
      ? nativeName
      : nativeName === 'Begin' || nativeName === 'End' || nativeName === 'Repeat'
        ? `${nativeName.toLowerCase()}Event`
        : nativeName.toLowerCase(),
    capture,
  ];
}
const eventTargets = new Map<string, readonly [string, boolean]>();

// Event delegation. Handlers for these bubbling events are stored on their elements and
// invoked by one listener per type on each mount root and portal host, in bubble order.
// Roots are the mount containers rather than the document, so a handler that stops
// propagation still shields listeners on the document and window. Capturing, custom and
// non-bubbling and keyboard events keep their own listeners: keyboard handlers must run
// before native ancestor handlers in overlays and editors. So do touchstart and touchmove: a
// container listener that may cancel them would stop the browser scrolling the whole view
// without waiting for script.
const delegatedEvents = /* @__PURE__ */ wordSet(
  'beforeinput click dblclick contextmenu focusin focusout input change mousedown mousemove mouseout mouseover mouseup pointerdown pointermove pointerout pointerover pointerup touchend',
);
// A disabled control receives no clicks or presses of its own; a press on its content still
// bubbles through it. Movement and focus events reach disabled controls as usual.
const disabledEvents = /* @__PURE__ */ wordSet('click dblclick mousedown mouseup');
type Delegating = Node & { disabled?: boolean };
const delegatedHandlers = (node: Node) =>
  node as unknown as Record<string, EventBinding | undefined>;
const delegateKeys = new Map<string, string>();
const delegateKey = (type: string) => {
  let key = delegateKeys.get(type);
  if (key === undefined) delegateKeys.set(type, (key = `$ew:${type}`));
  return key;
};
const delegatedTypes = new Set<string>();
const delegationHosts = new Map<Node, number>();
// A root nested inside another root has already run the handlers below it.
const delegatedThrough = new WeakMap<Event, Node>();
let hasDelegatedThrough = false;
let activeCurrentTarget: Node | undefined;
let activeEventPhase = 0;
const currentTargetDescriptor: PropertyDescriptor = {
  configurable: true,
  get: () => activeCurrentTarget,
};
const eventPhaseDescriptor: PropertyDescriptor = {
  configurable: true,
  get: () => activeEventPhase,
};
function dispatchDelegated(event: Event) {
  if (!event.bubbles) return;
  const host = event.currentTarget as Node;
  const key = delegateKey(event.type);
  const skipDisabled = disabledEvents.has(event.type);
  // Fast path: single delegation host in light DOM without nested roots.
  if (delegationHosts.size === 1 && !(hasDelegatedThrough && delegatedThrough.has(event))) {
    const origin = event.target as Node | null;
    if (origin) {
      let node: Node | null = origin;
      let firstNode: Node | undefined;
      let firstBinding: EventBinding | undefined;
      let extra: Node[] | undefined;
      let reachedHost = false;
      while (node) {
        if (node.nodeType === 11) break; // ShadowRoot: fall back to composedPath.
        const binding = delegatedHandlers(node)[key];
        if (binding) {
          if (!firstNode) {
            firstNode = node;
            firstBinding = binding;
          } else {
            (extra ??= []).push(node);
          }
        }
        if (node === host) {
          reachedHost = true;
          break;
        }
        node = node.parentNode;
      }
      if (reachedHost) {
        if (!firstNode) return;
        const prevTarget = activeCurrentTarget;
        const prevPhase = activeEventPhase;
        let defined = false;
        try {
          if (!(skipDisabled && (firstNode as Delegating).disabled)) {
            Object.defineProperty(event, 'currentTarget', currentTargetDescriptor);
            Object.defineProperty(event, 'eventPhase', eventPhaseDescriptor);
            defined = true;
            activeCurrentTarget = firstNode;
            activeEventPhase = firstNode === origin ? 2 : 3;
            firstBinding!.handleEvent(event);
          }
          if (extra && !event.cancelBubble) {
            for (let i = 0; i < extra.length; i++) {
              const cur = extra[i] as Delegating;
              const b = delegatedHandlers(cur)[key];
              if (b && !(skipDisabled && cur.disabled)) {
                if (!defined) {
                  Object.defineProperty(event, 'currentTarget', currentTargetDescriptor);
                  Object.defineProperty(event, 'eventPhase', eventPhaseDescriptor);
                  defined = true;
                }
                activeCurrentTarget = cur;
                activeEventPhase = cur === origin ? 2 : 3;
                b.handleEvent(event);
                if (event.cancelBubble) break;
              }
            }
          }
        } finally {
          activeCurrentTarget = prevTarget;
          activeEventPhase = prevPhase;
          if (defined) {
            delete (event as { currentTarget?: unknown }).currentTarget;
            delete (event as { eventPhase?: unknown }).eventPhase;
          }
          // A handler may mount an ancestor host (e.g. a Portal on document.body) during dispatch.
          if (delegationHosts.size > 1) {
            delegatedThrough.set(event, host);
            hasDelegatedThrough = true;
          }
        }
        return;
      }
    }
  }
  const reached = hasDelegatedThrough ? delegatedThrough.get(event) : undefined;
  const path = event.composedPath();
  const start = reached ? path.indexOf(reached) + 1 : 0;
  const end = path.indexOf(host);
  if (delegationHosts.size > 1) {
    delegatedThrough.set(event, host);
    hasDelegatedThrough = true;
  }
  const origin = path[0];
  const prevTarget = activeCurrentTarget;
  const prevPhase = activeEventPhase;
  let defined = false;
  try {
    for (let index = start; index <= end; index++) {
      const node = path[index] as Delegating;
      const binding = delegatedHandlers(node)[key];
      if (binding && !(skipDisabled && node.disabled)) {
        if (!defined) {
          // Handlers see the element they are written on, in the phase its own listener would see.
          Object.defineProperty(event, 'currentTarget', currentTargetDescriptor);
          Object.defineProperty(event, 'eventPhase', eventPhaseDescriptor);
          defined = true;
        }
        activeCurrentTarget = node;
        activeEventPhase = node === origin ? 2 : 3;
        binding.handleEvent(event);
        if (event.cancelBubble) break;
      }
    }
  } finally {
    activeCurrentTarget = prevTarget;
    activeEventPhase = prevPhase;
    if (defined) {
      delete (event as { currentTarget?: unknown }).currentTarget;
      delete (event as { eventPhase?: unknown }).eventPhase;
    }
  }
}
const armedKey = (type: string) => `$ew:armed:${type}`;
/**
 * A delegated type dispatched without bubbling (a synthetic `new Event('click')`) never
 * reaches the root's bubble listener. Its target gets a one-shot listener while the event is
 * still capturing, so the handler runs at the target in its native order.
 */
const armedFlags = (node: EventTarget) => node as unknown as Record<string, boolean | undefined>;
function armNonBubbling(event: Event) {
  const target = event.target;
  if (!target || !delegatedHandlers(target as Node)[delegateKey(event.type)]) return;
  const armed = armedKey(event.type);
  if (armedFlags(target)[armed]) return;
  armedFlags(target)[armed] = true;
  target.addEventListener(event.type, dispatchNonBubblingOnce, { once: true });
}
function dispatchNonBubblingOnce(event: Event) {
  armedFlags(event.currentTarget!)[armedKey(event.type)] = false;
  dispatchNonBubbling(event);
}
/** Reset progress once per dispatch, including redispatch of the same Event. */
function beginDelegatedDispatch(event: Event) {
  if (!event.bubbles) armNonBubbling(event);
  // Only redispatch needs to clear a previously reached host.
  if (!hasDelegatedThrough || !delegatedThrough.has(event)) return;
  const path = event.composedPath();
  for (let index = path.length - 1; index >= 0; index--) {
    if (delegationHosts.has(path[index] as Node)) {
      if (event.currentTarget === path[index]) delegatedThrough.delete(event);
      break;
    }
  }
}
/** Non-bubbling events must run at their native target, after capture listeners. */
function dispatchNonBubbling(event: Event) {
  if (event.bubbles) return;
  const target = event.currentTarget as Delegating;
  if (target.disabled && disabledEvents.has(event.type)) return;
  delegatedHandlers(target)[delegateKey(event.type)]?.handleEvent(event);
}
function listenAt(host: Node, type: string) {
  host.addEventListener(type, dispatchDelegated);
  host.addEventListener(type, beginDelegatedDispatch, true);
}
let attachEventHost: ((host: Node) => void) | undefined;
let detachEventHost: ((host: Node) => void) | undefined;
function delegate(type: string) {
  if (!attachEventHost) {
    attachEventHost = (host) => {
      for (const t of delegatedTypes) listenAt(host, t);
    };
    detachEventHost = (host) => {
      for (const t of delegatedTypes) {
        host.removeEventListener(t, dispatchDelegated);
        host.removeEventListener(t, beginDelegatedDispatch, true);
      }
    };
  }
  if (delegatedTypes.has(type)) return;
  delegatedTypes.add(type);
  for (const host of delegationHosts.keys()) listenAt(host, type);
}
/** Route delegated events that reach `host` to the handlers of the elements below it. */
function delegationHost(host: Node): () => void {
  const count = delegationHosts.get(host) ?? 0;
  delegationHosts.set(host, count + 1);
  if (!count) {
    activeControls?.attachHost(host);
    attachEventHost?.(host);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (delegationHosts.get(host) ?? 1) - 1;
    if (remaining > 0) {
      delegationHosts.set(host, remaining);
      return;
    }
    delegationHosts.delete(host);
    activeControls?.detachHost(host);
    detachEventHost?.(host);
  };
}
let activeEvents:
  | ((
      element: Element,
      name: string,
      value: unknown,
      report: ReportError,
      settlement: Settlement,
    ) => Binding)
  | undefined;
export function events() {
  activeEvents = (element, name, value, report, settlement) =>
    new EventBinding(element, name, value, report, settlement);
}
/**
 * One element event attribute. The binding is its own listener object, so a handler costs a
 * single allocation; its callback can be replaced without touching the listener, and Effects
 * it returns are owned until the handler or the element goes away.
 */
class EventBinding implements Binding {
  private effects: ReturnType<typeof eventEffects> | undefined;
  private listening = false;
  private disposed = false;
  private readonly type: string;
  private readonly capture: boolean;
  /** Whether the handler is reached through its mount root instead of its own listener. */
  private readonly delegated: boolean;
  constructor(
    private readonly element: Element,
    name: string,
    public value: unknown,
    private readonly report: ReportError,
    private readonly settlement: Settlement,
  ) {
    let target = eventTargets.get(name);
    if (!target) eventTargets.set(name, (target = eventTarget(name)));
    this.type = target[0];
    this.capture = target[1];
    this.delegated = !this.capture && !name.startsWith('on:') && delegatedEvents.has(this.type);
    if (value) this.listen();
  }
  handleEvent(event: Event) {
    if (this.disposed) return;
    try {
      const result = (this.value as ((event: Event) => JSX.EventResult) | undefined)?.(event);
      if (
        result != null &&
        typeof result === 'object' &&
        Effect.isEffect(result) &&
        !this.disposed
      ) {
        this.effects ??= eventEffects(this.report, this.settlement);
        this.effects.accept(result);
      }
    } catch (error) {
      reportSafely(this.report, error);
    } finally {
      // Restore only after an application handler commits or rejects an edit.
      // The target also covers handlers delegated to an ancestor.
      if (controlStateCount && event.target && restoringEvents.has(this.type))
        activeControls!.handled(event.target, this.type, event);
    }
  }
  set(next: unknown) {
    this.value = next;
    if (next && !this.listening) this.listen();
    else if (!next && this.listening) this.stop();
  }
  dispose() {
    this.disposed = true;
    this.stop();
  }
  private listen() {
    this.listening = true;
    if (this.delegated) {
      delegatedHandlers(this.element)[delegateKey(this.type)] = this;
      delegate(this.type);
    } else this.element.addEventListener(this.type, this, this.capture);
  }
  private stop() {
    if (this.listening) {
      this.listening = false;
      if (this.delegated) delegatedHandlers(this.element)[delegateKey(this.type)] = undefined;
      else if (!detaching) this.element.removeEventListener(this.type, this, this.capture);
    }
    this.effects?.dispose();
    this.effects = undefined;
  }
}
/** Per-attribute state owned by an element: a value, its replacement and its release. */
interface Binding {
  readonly value: unknown;
  set(value: unknown): void;
  dispose(): void;
}

/** One keyed row: what it currently shows, where it is, and how to refresh and release it. */
export interface Row<A> {
  item: A;
  index: number;
  /** The row's nodes; left undefined by a row whose content does not report its range. */
  range: ContentRange | undefined;
  update(item: A, index: number): void;
  dispose(): void;
}
type ChangedComparison =
  | {
      readonly kind: 'eq';
      readonly field: string | false | null;
      readonly previous: unknown;
      readonly next: unknown;
    }
  | { readonly kind: 'record'; readonly field: string | false | null; readonly keys: Set<string> }
  | { readonly kind: 'set'; readonly field: string | false | null; readonly keys: Set<unknown> };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// If only the selected value, per-row record, or Set changed, update only affected rows.
function changedComparison(
  hint: RowComparison | undefined,
  before: readonly unknown[],
  after: readonly unknown[],
): ChangedComparison | undefined {
  if (!hint || before.length !== after.length) return;
  if (hint[0] === 'record' || hint[0] === 'set') {
    const [kind, target, field] = hint;
    let slot = -1;
    for (let i = 0; i < after.length; i++) {
      if (Object.is(before[i], after[i])) continue;
      if (slot !== -1 || i !== target) return;
      slot = i;
    }
    if (slot === -1) return;
    const prev = before[slot];
    const next = after[slot];
    if (kind === 'record') {
      if (
        (prev !== undefined && prev !== null && !isPlainRecord(prev)) ||
        (next !== undefined && next !== null && !isPlainRecord(next))
      )
        return;
      const p = (prev ?? undefined) as Record<string, unknown> | undefined;
      const n = (next ?? undefined) as Record<string, unknown> | undefined;
      const keys = new Set<string>();
      if (p)
        for (const key in p)
          if (Object.hasOwn(p, key) && (!n || !Object.hasOwn(n, key) || !Object.is(p[key], n[key])))
            keys.add(key);
      if (n)
        for (const key in n)
          if (Object.hasOwn(n, key) && (!p || !Object.hasOwn(p, key) || !Object.is(p[key], n[key])))
            keys.add(key);
      return { kind: 'record', field, keys };
    }
    if (!(prev instanceof Set) || !(next instanceof Set)) return;
    const keys = new Set<unknown>();
    for (const item of prev) if (!next.has(item)) keys.add(item);
    for (const item of next) if (!prev.has(item)) keys.add(item);
    return { kind: 'set', field, keys };
  }
  const eqHint = hint as readonly [number, string | null | false, ...number[]];
  const [first, field] = eqHint;
  let slot = -1;
  for (let i = 0; i < after.length; i++) {
    if (Object.is(before[i], after[i])) continue;
    if (slot !== -1 || (i !== first && !eqHint.includes(i, 2))) return;
    slot = i;
  }
  if (slot === -1) return;
  return { kind: 'eq', field, previous: before[slot], next: after[slot] };
}

const opaqueField = Symbol('opaque row field');
function rowField(item: unknown, field: string | false): unknown {
  if (field === false) return item;
  // Don't invoke getters, including guarded reads the callback might never make.
  if (item === null || typeof item !== 'object') return opaqueField;
  try {
    const property = Object.getOwnPropertyDescriptor(item, field);
    if (!property || !('value' in property)) return opaqueField;
    // A proxy can expose a different value from its backing property.
    return Reflect.get(item, field);
  } catch {
    // Exotic objects may reject introspection. Let the original callback decide.
    return opaqueField;
  }
}

function comparisonChanged(value: unknown, change: ChangedComparison) {
  if (value === opaqueField) return true;
  if (change.kind === 'eq') return (value === change.previous) !== (value === change.next);
  if (change.kind === 'record') return change.keys.has(String(value));
  return change.keys.has(value);
}

function outerAffectsRow(change: ChangedComparison | undefined, item: unknown, identity: unknown) {
  return (
    !change ||
    comparisonChanged(change.field === null ? identity : rowField(item, change.field), change)
  );
}

/**
 * Keyed rows before `before`. `create` builds one row into the detached fragment it is given;
 * rows keep their identity, DOM and state across edits, filtering and reordering. Internal:
 * exported for the renderer's own tests.
 */
export function keyedRows<M, E, A>(
  scope: Scope<M, E>,
  parent: Node,
  before: Node | null,
  read: () => Rows<A> | readonly A[],
  outer: Dependencies,
  indexUsed: boolean | (() => boolean),
  create: (item: A, index: number, fragment: DocumentFragment) => Row<A>,
  comparison?: () => RowComparison | undefined,
): ContentRange {
  const end = ownerDocument(parent).createComment('');
  parent.insertBefore(end, before);
  const rows = new Map<A | Identity, Row<A>>();
  let reconciled = true;
  let previousList: Rows<A> | readonly A[] | undefined;
  let previousOuter: readonly unknown[] = [];
  // Proved once per immutable list. No second index or additional row references.
  let identityField: string | false | undefined;
  let previousIdentities: readonly (A | Identity)[] = [];
  /** The rows in document order, parallel to `previousIdentities`. */
  let ordered: Row<A>[] = [];
  // Plain arrays are keyed by value. Repeated values (tags, lines) are told apart by
  // their occurrence, so the second "a" stays the second "a".
  const repeats = new Map<A, A[]>();
  const valueIdentities = (items: readonly A[]) => {
    const seen = new Map<A, number>();
    const identities = items.map((item) => {
      const count = seen.get(item) ?? 0;
      seen.set(item, count + 1);
      if (!count) return item;
      let tokens = repeats.get(item);
      if (!tokens) repeats.set(item, (tokens = []));
      // An opaque token stands in for the repeated value in the row map.
      return (tokens[count - 1] ??= Symbol('repeated row') as A);
    });
    for (const item of repeats.keys()) if (!seen.has(item)) repeats.delete(item);
    return identities;
  };
  const update = () => {
    if (scope.disposed) return;
    const completed = reconciled;
    reconciled = false;
    const target = end.parentNode!;
    const next = read();
    const nextOuter = outer();
    const outerChanged = !equal(previousOuter, nextOuter);
    const changed =
      completed && outerChanged
        ? changedComparison(comparison?.(), previousOuter, nextOuter)
        : undefined;
    if (
      completed &&
      (next === previousList ||
        (previousList !== undefined &&
          'items' in next &&
          'items' in previousList &&
          next.items === previousList.items &&
          next.identity === previousList.identity))
    ) {
      if (changed && (changed.field === null || identityField === changed.field)) {
        if (changed.kind === 'eq') {
          const previous = rows.get(changed.previous as Identity);
          const current = rows.get(changed.next as Identity);
          if (previous !== current) {
            if (previous) previous.update(previous.item, previous.index);
            if (current && !scope.disposed) current.update(current.item, current.index);
          }
        } else if (changed.kind === 'record') {
          for (const key of changed.keys) {
            const row =
              rows.get(key) ??
              (key !== '' && Number.isFinite(Number(key)) ? rows.get(Number(key)) : undefined);
            if (row) {
              row.update(row.item, row.index);
              if (scope.disposed) return;
            }
          }
        } else {
          for (const key of changed.keys) {
            const row = rows.get(key as Identity);
            if (row) {
              row.update(row.item, row.index);
              if (scope.disposed) return;
            }
          }
        }
      } else if (outerChanged) {
        let matchesKeys = true;
        for (const row of rows.values()) {
          if (changed && changed.field !== null) {
            const value = rowField(row.item, changed.field);
            if (value !== previousIdentities[row.index]) matchesKeys = false;
            if (!comparisonChanged(value, changed)) continue;
          }
          row.update(row.item, row.index);
          if (scope.disposed) return;
        }
        if (changed && matchesKeys) identityField = changed.field ?? undefined;
      }
      previousOuter = nextOuter;
      reconciled = true;
      return;
    }
    identityField = undefined;
    const collection = 'items' in next ? next : undefined;
    const items = collection ? collection.items : (next as readonly A[]);
    const clearContainer = () => {
      if (
        !isElement(target) ||
        target.firstChild !== ordered[0]?.range!.start ||
        target.lastChild !== end
      )
        return false;
      detached(() => {
        for (const row of rows.values()) {
          row.dispose();
          if (scope.disposed) break;
        }
      });
      if (scope.disposed) return true;
      target.replaceChildren(end);
      rows.clear();
      previousIdentities = [];
      ordered = [];
      return true;
    };
    // A list filling its container can clear the DOM in one operation. Root lists
    // and lists with adjacent content retain their bounded per-row removal path.
    if (!items.length && rows.size && clearContainer()) {
      if (scope.disposed) return;
      previousList = next;
      previousOuter = nextOuter;
      reconciled = true;
      return;
    }
    // Inline keys can reuse a proven unique sequence only after a complete reconciliation.
    // Switching from a plain array may leave opaque occurrence tokens in previousIdentities.
    const verified =
      completed &&
      previousList &&
      'items' in previousList &&
      rows.size === previousIdentities.length
        ? (previousIdentities as readonly Identity[])
        : undefined;
    const identities: readonly (A | Identity)[] = collection
      ? identitiesOf(collection, verified)
      : valueIdentities(items);
    const tracksIndex = typeof indexUsed === 'function' ? indexUsed() : indexUsed;
    // The same rows in the same order: an edit, with nothing to add, remove or move.
    if (completed && identities.length === previousIdentities.length) {
      let same = true;
      if (identities !== previousIdentities)
        for (let index = 0; index < identities.length; index++)
          if (identities[index] !== previousIdentities[index]) {
            same = false;
            break;
          }
      if (same) {
        for (let index = 0; index < items.length; index++) {
          const row = ordered[index]!;
          const item = items[index]!;
          if (
            row.item !== item ||
            (outerChanged && outerAffectsRow(changed, item, identities[index]))
          ) {
            row.update(item, index);
            if (scope.disposed) return;
          }
        }
        previousList = next;
        previousOuter = nextOuter;
        previousIdentities = identities;
        reconciled = true;
        return;
      }
    }
    if (rows.size) {
      // If lengths match and every incoming unique identity already exists, nothing is removed.
      let allPresent = rows.size === identities.length;
      if (allPresent) {
        for (let i = 0; i < identities.length; i++) {
          if (!rows.has(identities[i]!)) {
            allPresent = false;
            break;
          }
        }
      }
      if (!allPresent) {
        const keep = new Set(identities);
        let survivor = false;
        for (const key of rows.keys())
          if (keep.has(key)) {
            survivor = true;
            break;
          }
        if (!survivor && clearContainer()) {
          if (scope.disposed) return;
        } else
          for (const [key, row] of rows) {
            if (keep.has(key)) continue;
            const first = row.range!.start;
            const last = row.range!.end;
            detached(() => row.dispose());
            if (scope.disposed) return;
            remove(first, last);
            rows.delete(key);
          }
      }
    }
    // New rows are built into one detached fragment and enter the document together.
    let fragment: DocumentFragment | undefined;
    const nextOrdered: Row<A>[] = [];
    const oldOrder = completed ? new Int32Array(items.length) : undefined;
    let previousIndex = -1;
    let insertion: Row<A> | undefined;
    // Failed rendering can leave row indices ahead of the actual DOM order.
    let orderChanged = !completed;
    try {
      for (let index = 0; index < items.length; index++) {
        const key = identities[index]!;
        const row = rows.get(key);
        const item = items[index]!;
        if (!row) {
          if (insertion) orderChanged = true;
          fragment ??= buildFragment(target);
          const mark = fragment.lastChild;
          let created: Row<A>;
          try {
            created = create(item, index, fragment);
          } catch (error) {
            removeAfter(fragment, mark);
            throw error;
          }
          if (scope.disposed) {
            created.dispose();
            return;
          }
          created.range ??= boundRange(fragment, mark);
          rows.set(key, created);
          nextOrdered[index] = created;
          if (oldOrder) oldOrder[index] = -1;
        } else {
          // A single contiguous run can enter directly at its final position. Multiple
          // runs or reordered survivors still need the general move algorithm.
          const oldIdx = row.index;
          if (oldOrder) oldOrder[index] = oldIdx;
          if (fragment && !insertion) insertion = row;
          if (oldIdx < previousIndex) orderChanged = true;
          previousIndex = oldIdx;
          nextOrdered[index] = row;
          if (
            row.item !== item ||
            (tracksIndex && oldIdx !== index) ||
            (outerChanged && outerAffectsRow(changed, item, key))
          ) {
            row.update(item, index);
            if (scope.disposed) return;
          } else row.index = index;
        }
      }
    } finally {
      if (fragment?.firstChild && !scope.disposed)
        target.insertBefore(fragment, orderChanged ? end : (insertion?.range?.start ?? end));
    }
    if (orderChanged) {
      let order: Int32Array;
      if (oldOrder) {
        order = oldOrder;
      } else {
        const positions = new Map<A | Identity, number>();
        for (let i = 0; i < previousIdentities.length; i++)
          positions.set(previousIdentities[i]!, i);
        order = new Int32Array(identities.length);
        for (let i = 0; i < identities.length; i++) order[i] = positions.get(identities[i]!) ?? -1;
      }
      const stationary = stationaryIndices(order);
      let anchor: Node = end;
      const doc = ownerDocument(target);
      const move = Reflect.get(target, 'moveBefore');
      const hasMove = typeof move === 'function';
      for (let index = identities.length - 1; index >= 0; index--) {
        const row = nextOrdered[index]!;
        const first = row.range!.start;
        const last = row.range!.end;
        if (!stationary[index] && last.nextSibling !== anchor) {
          const focused = doc.activeElement;
          let node: Node | null = first;
          while (node) {
            const following: Node | null = node.nextSibling;
            if (hasMove && target.isConnected && node.isConnected) move.call(target, node, anchor);
            else target.insertBefore(node, anchor);
            if (node === last) break;
            node = following;
          }
          if (isFocusable(focused) && focused.isConnected && doc.activeElement !== focused)
            focused.focus({ preventScroll: true });
        }
        anchor = first;
      }
    }
    previousList = next;
    previousOuter = nextOuter;
    previousIdentities = identities;
    ordered = nextOrdered;
    reconciled = true;
  };
  scope.jobs.push(update);
  scope.cleanups.push(() => {
    detached(() => {
      for (const row of rows.values()) row.dispose();
    });
    rows.clear();
    ordered = [];
  });
  update();
  return {
    get start() {
      const first = ordered[0];
      return first ? first.range!.start : end;
    },
    end,
  };
}

export function child<M, E, C, F>(
  scope: Scope<M, E>,
  parent: Node,
  before: Node | null,
  definition: View<C, F>,
  dependencies: Dependencies,
  model: () => C,
  send: Send<F>,
) {
  const child = new Scope(model(), send, scope.report, scope.settlement);
  scope.cleanups.push(() => child.dispose());
  const range = definition.build(child, parent, before);
  scope.watch(dependencies, () => {
    const next = model();
    if (!Object.is(child.value, next)) child.set(next);
  });
  return range;
}

/** A late-bound compiled definition owns one replaceable DOM region. */
export function viewRegion<M, E>(
  scope: Scope<M, E>,
  parent: Node,
  before: Node | null,
  options: { manual?: boolean; report?: ReportError } = {},
) {
  const { start, end } = markers(parent, before);
  let active: Scope<M, E> | undefined;
  let definition: View<M, E> | undefined;
  if (!options.manual) scope.jobs.push(() => active?.set(scope.value));
  scope.cleanups.push(() => {
    const previous = active;
    if (previous) detached(() => previous.dispose());
    remove(start, end);
  });
  return (next: View<M, E> | undefined) =>
    commitDom(() => {
      if (scope.disposed) return;
      if (definition === next) {
        active?.set(scope.value);
        return;
      }
      const previous = active;
      active = undefined;
      definition = undefined;
      if (previous) detached(() => previous.dispose());
      if (scope.disposed) return;
      clear(start, end);
      if (!next) return;
      const child = new Scope(
        scope.value,
        scope.send,
        options.report ?? scope.report,
        scope.settlement,
      );
      const fragment = buildFragment(end.parentNode!);
      active = child;
      definition = next;
      try {
        next.build(child, fragment, null);
        if (scope.disposed || active !== child) child.dispose();
        else end.parentNode!.insertBefore(fragment, end);
      } catch (error) {
        child.dispose();
        if (active === child) {
          active = undefined;
          definition = undefined;
        }
        throw error;
      }
    });
}

function attachCreator<T extends Element>(value: DomMountInput<T>): AttachMount | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) {
    const items = value as readonly DomMountInput<T>[];
    for (let i = 0; i < items.length; i++) {
      const found = attachCreator(items[i]);
      if (found) return found;
    }
    return undefined;
  }
  return (value as { readonly [attachMountKey]?: AttachMount })[attachMountKey];
}
export function attach<M, E, T extends Element>(
  scope: Scope<M, E>,
  element: T,
  dependencies: Dependencies,
  read: () => DomMountInput<NoInfer<T>>,
) {
  let update: ((mount: DomMountInput<T>) => void) | undefined;
  scope.watch(dependencies, () => {
    const mount = read();
    if (update) update(mount);
    else if (mount) {
      const create = attachCreator(mount);
      if (create) update = create(scope, element, mount);
    }
  });
}
export function portal<M, E>(
  scope: Scope<M, E>,
  build: Build<M, E>,
  mount: () => Element | undefined = () => undefined,
  document: Document = globalThis.document,
) {
  let target: Element | undefined;
  let range: ContentRange | undefined;
  let child: Scope<M, E> | undefined;
  let svg = false;
  let undelegate: (() => void) | undefined;
  const dispose = () => {
    const previous = child;
    const previousRange = range;
    const release = undelegate;
    child = undefined;
    range = undefined;
    target = undefined;
    undelegate = undefined;
    if (previous) detached(() => previous.dispose());
    if (previousRange) remove(previousRange.start, previousRange.end);
    release?.();
  };
  scope.cleanups.push(dispose);
  const update = () => {
    const next = mount() ?? document.body;
    const nextSvg = svgChildren(next);
    if (!child || svg !== nextSvg) {
      dispose();
      if (scope.disposed) return;
      svg = nextSvg;
      target = next;
      // A wrapper would break native slots and table/SVG parent semantics.
      range = markers(next, null);
      undelegate = delegationHost(next);
      child = new Scope(scope.value, scope.send, scope.report, scope.settlement);
      build(child, next, range.end);
      return;
    }
    if (target !== next) {
      const focused = target!.ownerDocument.activeElement;
      let node: Node | null = range!.start;
      while (node) {
        const following: Node | null = node.nextSibling;
        const move = Reflect.get(next, 'moveBefore');
        if (
          typeof move === 'function' &&
          next.isConnected &&
          node.isConnected &&
          next.ownerDocument === node.ownerDocument
        )
          move.call(next, node, null);
        else next.appendChild(node);
        if (node === range!.end) break;
        node = following;
      }
      undelegate?.();
      undelegate = delegationHost(next);
      target = next;
      if (
        isFocusable(focused) &&
        focused.isConnected &&
        focused.ownerDocument.activeElement !== focused
      )
        focused.focus({ preventScroll: true });
    }
    child.set(scope.value);
  };
  scope.jobs.push(update);
  update();
}
