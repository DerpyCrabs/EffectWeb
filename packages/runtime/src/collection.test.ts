import { expect, it } from 'vitest';
import { entities } from './collection.js';
import { collection } from './collection.js';
import { program } from './program.js';

it('shares protected published arrays without changing ownership', () => {
  const source = program({
    initial: { items: [{ id: 1, tags: ['x'] }] },
    update: (model) => ({ model }),
  });
  try {
    const rows = collection<{ id: number; tags: string[] }>((item) => item.id);
    let notifications = 0;
    source.subscribe(() => notifications++);
    const result = rows.share(source.model().items, [{ id: 1, tags: ['x'] }]);
    expect(result).toBe(source.model().items);
    const inserted = rows.share(result, [...result, { id: 2, tags: [] }]);
    expect(inserted).toHaveLength(2);
    expect(inserted[0]).toBe(result[0]);
    expect(source.model().items).toHaveLength(1);
    expect(notifications).toBe(0);
  } finally {
    source.dispose();
  }
});

it('keeps entity identity through reorder, filtering and immutable revisions', () => {
  const a = { id: 'a', title: 'A' },
    b = { id: 'b', title: 'B' };
  const items = [a, b];
  const rows = entities(items);
  expect(entities(items)).toBe(rows);
  expect(rows.items.map((item) => item.title)).toEqual(['A', 'B']);
  const reversed = entities([b, a]);
  expect(reversed.items.map(reversed.identity)).toEqual(['b', 'a']);
  const revised = entities([{ ...a, title: 'Updated' }, b]);
  expect(revised.filter((item) => item.id === 'a').items.map(revised.identity)).toEqual(['a']);
  expect(rows.items[0]?.title).toBe('A');
  expect(revised.items[0]?.title).toBe('Updated');
});

it('represents unavailable entities with stable empty rows', () => {
  expect(entities(undefined)).toBe(entities(undefined));
  expect(entities(undefined).length).toBe(0);
});

it('shares refetched entities across insertions, removal and reorder without hiding edits', async () => {
  const { collection } = await import('./collection.js');
  const items = collection<{ id: number; title: string; nested: { value: string } }>(
    (item) => item.id,
  );
  const before = [
    { id: 1, title: 'A', nested: { value: 'same' } },
    { id: 2, title: 'B', nested: { value: 'same' } },
  ];
  expect(items.share(before, structuredClone(before))).toBe(before);
  const next = [
    { id: 3, title: 'C', nested: { value: 'new' } },
    { ...structuredClone(before[1]!), title: 'Edited' },
    structuredClone(before[0]!),
  ];
  const result = items.share(before, next);
  expect(result).toEqual(next);
  expect(items.share(before, next)).toBe(result);
  expect(result[0]).toBe(next[0]);
  expect(result[1]).not.toBe(before[1]);
  expect(result[1]!.nested).toBe(before[1]!.nested);
  expect(result[2]).toBe(before[0]);
  expect(items.share(before, [structuredClone(before[1]!)])[0]).toBe(before[1]);
  expect(before[1]!.title).toBe('B');
  const reordered = [before[1]!, before[0]!];
  expect(items.share(before, reordered)).toBe(reordered);
});

it('uses collection scope and composite identities without conflating entities', async () => {
  const { collection } = await import('./collection.js');
  const messages = collection<{ peer: string; id: number; body: string }>(
    (item) => `${item.peer}:${item.id}`,
  );
  const old = [
    { peer: 'a', id: 1, body: 'first' },
    { peer: 'b', id: 1, body: 'second' },
  ];
  const result = messages.share(old, structuredClone([...old].reverse()));
  expect(result[0]).toBe(old[1]);
  expect(result[1]).toBe(old[0]);
  expect(messages.share([], structuredClone(old))).toEqual(old);
  expect(() => messages.share(old, [old[0]!, { ...old[0]! }])).toThrow(
    'Duplicate collection identity',
  );
});

it('rejects duplicate identities at construction and on unchanged share fast paths', async () => {
  const { collection } = await import('./collection.js');
  const domain = collection<{ id: number }>((item) => item.id);
  const duplicate = [{ id: 3 }, { id: 3 }];
  for (const operation of [
    () => domain.from(duplicate),
    () => domain.share(duplicate, duplicate),
    () => domain.share([], duplicate),
    () => domain.share(duplicate, []),
  ]) {
    expect(operation).toThrow('indices 0 and 1');
  }
});

it('validates identities for sparse-array positions as well as present elements', async () => {
  const { collection } = await import('./collection.js');
  const domain = collection<undefined>(() => 'same');
  const sparse: undefined[] = [];
  sparse.length = 2;
  expect(() => domain.from(sparse)).toThrow('indices 0 and 1');
});

it('names the row that has no id instead of reporting a duplicate identity', () => {
  expect(() => entities([{ id: 'a' }, {} as { id: string }])).toThrow(/row at index 1 has no id/u);
});

it('reuses validated identity work across rendering and sharing, scoped to the collection', async () => {
  const { identitiesOf } = await import('./collection.js');
  let reads = 0;
  const domain = collection<{ id: number }>((item) => {
    reads++;
    return item.id;
  });
  const items = [{ id: 4 }, { id: 9 }];
  const rows = domain.from(items);
  expect(identitiesOf(rows)).toEqual([4, 9]);
  expect(identitiesOf(rows)).toBe(identitiesOf(domain.from(items)));
  expect(reads).toBe(2);
  const next = items.map((item) => ({ ...item }));
  expect(domain.share(items, next)).toBe(items);
  expect(identitiesOf(domain.from(next))).toEqual([4, 9]);
  expect(reads).toBe(4);
  const positions = collection<{ id: number }>((_, index) => index);
  expect(identitiesOf(positions.from(items))).toEqual([0, 1]);
  expect(identitiesOf(positions.from(items).slice(1))).toEqual([0]);
  expect(identitiesOf(positions.from(items).filter((item) => item.id === 9))).toEqual([0]);
});

it('preserves custom Rows identity receivers and validates untrusted rows', async () => {
  const { identitiesOf } = await import('./collection.js');
  for (const validated of [true, undefined] as const) {
    const rows = {
      ...entities([{ id: 1 }, { id: 2 }]),
      prefix: 'custom',
      identity(item: { id: number }) {
        return `${this.prefix}:${item.id}`;
      },
    };
    if (!validated) delete rows.validated;
    expect(identitiesOf(rows)).toEqual(['custom:1', 'custom:2']);
  }
  const duplicate = { ...entities([{ id: 1 }]), items: [{ id: 2 }, { id: 2 }] };
  delete duplicate.validated;
  expect(() => identitiesOf(duplicate)).toThrow('indices 0 and 1');
});

it('shares an appended suffix after aligned edits and moves, and still rejects duplicate keys', () => {
  const rows = collection<{ id: number }>((row) => row.id);
  const previous = [{ id: 0 }, { id: 1 }];
  const tail = { id: 2 };
  const aligned = rows.share(previous, [{ id: 0 }, previous[1]!, tail]);
  expect(aligned[0]).toBe(previous[0]);
  expect(aligned[2]).toBe(tail);
  const moved = rows.share(previous, [{ id: 1 }, tail, { id: 0 }]);
  expect(moved[2]).toBe(previous[0]);
  expect(() => rows.share(previous, [...previous, { id: 0 }])).toThrow(/Duplicate/);
});

it('reuses verified inline keys and diagnoses collisions against the matching prefix', async () => {
  const { identitiesOf, keyed } = await import('./collection.js');
  const visited: number[] = [];
  const keys = (items: number[], previous?: readonly number[]) =>
    identitiesOf(
      keyed(items, (id, index) => {
        visited.push(index);
        return id;
      }),
      previous,
    );
  const previous = [0, 1, Number.NaN, 3];
  expect(keys(previous.slice(), previous)).toBe(previous);
  expect(visited).toEqual([0, 1, 2, 3]);
  expect(keys([0, 1], previous)).toEqual([0, 1]);
  expect(keys([0, 1, 4, 5], previous)).toEqual([0, 1, 4, 5]);
  expect(() => keys([0, 1, Number.NaN, Number.NaN], previous)).toThrow('indices 2 and 3');
  expect(() => keys([0, 1, -0], previous)).toThrow('indices 0 and 2');
  expect(previous).toEqual([0, 1, Number.NaN, 3]);
});
