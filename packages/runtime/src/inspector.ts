import type { ProgramEvent } from './program.js';

/** One observation. Sequence numbers are stable across eviction and clearing. */
export interface Inspection<Model, Message> {
  readonly id: number;
  readonly event: ProgramEvent<Model, Message>;
  readonly changed: readonly string[];
}

function record(value: unknown): value is object {
  if (!value || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype || Array.isArray(value);
}

function changes(before: unknown, after: unknown): string[] {
  if (Object.is(before, after)) return [];
  if (!record(before) || !record(after) || Array.isArray(before) || Array.isArray(after))
    return ['$'];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => {
    const a = Object.getOwnPropertyDescriptor(before, key);
    const b = Object.getOwnPropertyDescriptor(after, key);
    return !a || !b || !Object.is(a.value, b.value) || a.get !== b.get || a.set !== b.set;
  });
}

// Render only own data fields. Never call application getters, toString or toJSON.
function preview(value: unknown): string {
  let remaining = 120;
  const visit = (item: unknown, depth: number): unknown => {
    if (typeof item === 'string') return item.length > 500 ? item.slice(0, 500) + '…' : item;
    if (typeof item === 'function') return '[function]';
    if (typeof item === 'number' && !Number.isFinite(item)) return String(item);
    if (typeof item !== 'object' || item === null)
      return typeof item === 'bigint' || typeof item === 'symbol' || item === undefined
        ? String(item)
        : item;
    if (!record(item)) return '[opaque]';
    if (!depth) return '…';
    const result = Object.create(null) as Record<string, unknown>;
    const array = Array.isArray(item);
    const length = array ? item.length : 0;
    const keys = array
      ? Array.from({ length: Math.min(length, remaining) }, (_, index) => String(index))
      : Object.keys(item);
    for (const key of keys) {
      if (remaining <= 0) break;
      remaining--;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      result[key] =
        descriptor && 'value' in descriptor ? visit(descriptor.value, depth - 1) : '[accessor]';
    }
    if (Object.keys(result).length < (array ? length : keys.length)) result['…'] = '…';
    return array ? Object.values(result) : result;
  };
  return JSON.stringify(visit(value, 5), null, 2);
}

/**
 * Record immutable snapshots for local debugging. Selecting a past observation only changes
 * the inspector. No command, subscription, view or application callback is replayed.
 */
export function createInspector<Model, Message>(options: { readonly limit?: number } = {}) {
  const limit = options.limit ?? 200;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Expected a positive history limit');
  type Entry = Inspection<Model, Message>;
  const history: Entry[] = [];
  const panels = new Set<() => void>();
  let sequence = 0;
  let cursor: Entry | undefined;
  const selected = () => cursor ?? history.at(-1);
  const refresh = () => {
    for (const panel of panels) panel();
  };
  const seek = (id: number) => {
    const entry = history.find((item) => item.id === id);
    if (!entry) throw new RangeError('Observation is outside the retained history');
    cursor = entry;
    refresh();
  };
  const resume = () => {
    cursor = undefined;
    refresh();
  };
  const clear = () => {
    history.length = 0;
    resume();
  };
  const inspect = (event: ProgramEvent<Model, Message>) => {
    const changed = 'previous' in event ? changes(event.previous, event.model) : [];
    history.push(
      Object.freeze({
        id: ++sequence,
        event: Object.freeze({ ...event }),
        changed: Object.freeze(changed),
      }),
    );
    if (history.length > limit && history.shift() === cursor) cursor = history[0];
    refresh();
  };
  const mount = (parent: Element) => {
    const doc = parent.ownerDocument;
    const host = doc.createElement('section');
    host.setAttribute('aria-label', 'EffectWeb inspector');
    const root = host.attachShadow({ mode: 'open' });
    const style = doc.createElement('style');
    style.textContent = `
      :host{display:block;color-scheme:dark;font:13px/1.5 system-ui;color:#e3edf8;background:#131b26;border-radius:10px;padding:14px}
      header,nav{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      header{justify-content:space-between;margin-bottom:12px}
      output{color:#7ee2c0;font-variant-numeric:tabular-nums}
      button,select{font:inherit;color:inherit;background:#233146;border:1px solid #495a71;border-radius:5px;padding:5px 9px}
      button:enabled{cursor:pointer} button:enabled:hover{background:#324864} button:disabled{opacity:.5}
      select{flex:1;min-width:9em;max-width:100%}
      pre{padding:10px;background:#0b121d;border-radius:5px;max-height:24em;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 0 0}
    `;
    const header = doc.createElement('header');
    const title = doc.createElement('strong');
    title.textContent = 'EffectWeb inspector';
    const status = doc.createElement('output');
    header.append(title, status);
    const nav = doc.createElement('nav');
    nav.setAttribute('aria-label', 'History');
    const button = (label: string, action: () => void) => {
      const node = doc.createElement('button');
      node.type = 'button';
      node.textContent = label;
      node.addEventListener('click', action);
      return node;
    };
    const previous = button('Previous', () => seek(selected()!.id - 1));
    const next = button('Next', () => seek(selected()!.id + 1));
    const live = button('Live', resume);
    const reset = button('Clear', clear);
    const list = doc.createElement('select');
    list.setAttribute('aria-label', 'Recorded event');
    list.addEventListener('change', () => seek(Number(list.value)));
    nav.append(previous, next, list, live, reset);
    const detail = doc.createElement('pre');
    root.append(style, header, nav, detail);
    const render = () => {
      const entry = selected();
      status.textContent = entry
        ? (cursor ? 'Paused' : 'Live') + ' · ' + entry.id + ' / ' + sequence
        : 'Waiting for events';
      previous.disabled = !entry || entry === history[0];
      next.disabled = !entry || entry === history.at(-1);
      live.disabled = !cursor;
      reset.disabled = !entry;
      // Preserve the selector while keyboard navigation and new events overlap.
      while (
        list.firstElementChild &&
        Number(list.firstElementChild.getAttribute('value')) < (history[0]?.id ?? Infinity)
      )
        list.firstElementChild.remove();
      for (let index = list.options.length; index < history.length; index++) {
        const { id, event } = history[index]!;
        const option = doc.createElement('option');
        option.value = String(id);
        const info =
          'phase' in event
            ? event.phase + ' ' + preview(event.key).replace(/\s+/gu, ' ')
            : event.type === 'message'
              ? preview(event.message).replace(/\s+/gu, ' ').slice(0, 70)
              : '';
        option.textContent = id + ' · ' + event.type + ' ' + info;
        list.append(option);
      }
      list.value = String(entry?.id ?? '');
      if (!entry) {
        detail.textContent = '';
        return;
      }
      const { event, changed } = entry;
      const lines: string[] = [];
      if (event.type === 'message') lines.push('Message', preview(event.message));
      if ('phase' in event)
        lines.push(
          event.type + ' · ' + event.phase,
          preview(event.key),
          ...('policy' in event ? [event.policy] : []),
        );
      if ('previous' in event)
        lines.push(
          'Changed · ' + (changed.join(', ') || 'none'),
          'Previous model',
          preview(event.previous),
        );
      lines.push('Model', preview(event.model));
      detail.textContent = lines.join('\n');
    };
    render();
    panels.add(render);
    parent.append(host);
    return () => {
      panels.delete(render);
      host.remove();
    };
  };
  return {
    inspect,
    entries: (): readonly Entry[] => history.slice(),
    selected,
    seek,
    resume,
    clear,
    mount,
  };
}
