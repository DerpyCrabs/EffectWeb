import { Effect } from 'effect';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { describe, expect, it, vi } from 'vitest';
import { component, modelOwner, view } from 'effectweb';
import { infiniteQuery, infiniteResource, observeQuery, query, queryCache } from './index.js';

describe('query audit improvements', () => {
  it('supports zero-arg Query<true> across cache.getQueryData/prefetch/setQueryData/updateQueryData', async () => {
    const me = query({ name: 'me', load: () => Effect.succeed('alice') });
    const cache = queryCache();
    expect(cache.getQueryData(me)).toBeUndefined();
    const fetched = await Effect.runPromise(cache.prefetch(me));
    expect(fetched).toBe('alice');
    expect(cache.getQueryData(me)).toBe('alice');
    cache.setQueryData(me, 'bob');
    expect(cache.getQueryData(me)).toBe('bob');
    cache.updateQueryData(me, (prev) => `${prev}!`);
    expect(cache.getQueryData(me)).toBe('bob!');
    const refreshed = await Effect.runPromise(cache.prefetch(me, { refresh: true }));
    expect(refreshed).toBe('alice');
    cache.dispose();
  });

  it('accepts ComponentOwner and InfiniteQuery in observeQuery, and owner in infiniteResource', async () => {
    const me = query({ name: 'me2', load: () => Effect.succeed('ada') });
    const pages = infiniteQuery({
      name: 'pages2',
      initial: 0,
      load: (tag: string, page: number) => Effect.succeed(`${tag}:${page}`),
      next: (_val, page) => (page < 2 ? page + 1 : undefined),
    });
    const cache = queryCache();
    const owner = modelOwner({
      pages: AsyncResult.initial<{ pages: readonly { param: number; value: string }[] }, never>(),
    });
    const infObs = observeQuery(owner, cache, pages, 'pages');
    infObs.select('x');
    const infOwned = infiniteResource(owner, cache, pages);
    infOwned.select('x');
    await new Promise((r) => setTimeout(r, 10));
    expect(AsyncResult.isSuccess(owner.read().pages)).toBe(true);
    owner.dispose();
    // ComponentOwner keyed observeQuery compiles and works:
    const Comp = component(
      { init: () => ({ me: AsyncResult.initial<string, never>() }) },
      (compOwner) => {
        const res = observeQuery(compOwner, cache, me, 'me');
        res.select();
        return view((m) => (AsyncResult.isSuccess(m.me) ? m.me.value : '...'));
      },
    );
    expect(Comp).toBeDefined();
    cache.dispose();
  });

  it('routes observer errors to queryCache onDefect option', () => {
    const defects = vi.fn();
    const q = query({ name: 'defect-test', load: () => Effect.succeed(1) });
    const cache = queryCache({ onDefect: defects });
    const owner = modelOwner({});
    const res = observeQuery(owner, cache, q, () => {
      throw new Error('listener boom');
    });
    res.select();
    cache.setQueryData(q, 2);
    expect(defects).toHaveBeenCalled();
    owner.dispose();
    cache.dispose();
  });
});
