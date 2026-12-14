// Each example is compiled independently by test:docs. Keys include the import path
// because different packages can export the same name.
export const examples = {
  'effectweb:view': `import { view } from 'effectweb';

type City = { readonly name: string; readonly country: string };

export const CityLabel = view<City>(({ name, country }) => (
  <span>{name}, {country}</span>
));`,

  'effectweb:list': `import { entities, list, view } from 'effectweb';

type City = { readonly id: string; readonly name: string };

export const Results = view<{ cities: readonly City[] }>(({ cities }) => (
  <ul>{list(entities(cities), city => <li>{city.name}</li>)}</ul>
));`,

  'effectweb:component': `import { component, view } from 'effectweb';

export const Favorite = component<{}, { saved: boolean }>(
  { init: () => ({ saved: false }) },
  view(({ saved }, patch) => (
    <button aria-pressed={saved} onClick={() => patch({ saved: !saved })}>
      {saved ? 'Saved' : 'Save city'}
    </button>
  )),
);`,

  'effectweb:modelOwner': `import { modelOwner } from 'effectweb';

export function cityPicker() {
  const owner = modelOwner({ city: 'Rome' });
  return {
    source: owner.source,
    select: (city: string) => owner.patch({ city }),
    lifetime: owner,
  };
}`,

  'effectweb:RunPolicy': `import { Effect } from 'effect';
import { modelOwner } from 'effectweb';
import * as AsyncResult from 'effect/reactivity/AsyncResult';

export function citySearch(find: (q: string) => Effect.Effect<string[], Error>) {
  const owner = modelOwner({ hits: AsyncResult.initial<string[], Error>() });
  return {
    source: owner.source,
    search: (q: string) => owner.task('hits', find(q), 'replace'),
    lifetime: owner,
  };
}`,

  'effectweb:available': `import type { AsyncResult } from 'effect/reactivity/AsyncResult';
import { available, resourceError, view } from 'effectweb';

export const Price = view<{ result: AsyncResult<number, Error> }>(({ result }) => (
  <output aria-busy={result.waiting}>
    {available(result) ?? '—'} {resourceError(result)}
  </output>
));`,

  'effectweb:observe': `import { observe, view, type Source } from 'effectweb';

export const ResultCount = view<{ count: Source<number> }>(({ count }) => (
  <p>{observe(count, n => <span>{n} matches</span>)}</p>
));`,

  'effectweb:domMount': `import { domMount, view } from 'effectweb';

const focus = domMount((input: HTMLInputElement) => input.focus());
export const Search = view<{}>(() => <input aria-label="City" use={focus} />);`,

  'effectweb:mount': `import { mount, view } from 'effectweb';

const Title = view<{ city: string }>(({ city }) => <h1>{city}</h1>);
export function showCity(parent: HTMLElement) {
  const screen = mount(parent, Title, { city: 'Rome' });
  return () => screen.dispose();
}`,

  'effectweb/advanced:projectionSource': `import { projectionSource } from 'effectweb/advanced';

const selected = new Set<string>();
export const cities = projectionSource({ project: () => [...selected] });
export function addCity(id: string) {
  selected.add(id);
  cities.changed();
}`,

  'effectweb/testing:controlledEffect': `import { Effect, Fiber } from 'effect';
import { controlledEffect } from 'effectweb/testing';

export const fixture = Effect.gen(function* () {
  const lookup = controlledEffect<string>();
  const fiber = yield* Effect.forkChild(lookup.effect);
  yield* Effect.yieldNow;
  lookup.succeed('Rome');
  return yield* Fiber.join(fiber);
});`,

  'effectweb/profiling:startProfile': `import { startProfile, stopProfile } from 'effectweb/profiling';

export function measure(update: () => void) {
  startProfile({ maxEntries: 100 });
  try {
    update();
  } finally {
    console.table(stopProfile().entries);
  }
}`,

  '@effectweb/query:query': `import { Effect } from 'effect';
import { query } from '@effectweb/query';

const cities = ['Rome', 'Paris', 'Porto'];
export const search = query({
  name: 'cities',
  load: ({ prefix }: { prefix: string }) =>
    Effect.sync(() => cities.filter(city => city.startsWith(prefix))),
});`,

  '@effectweb/base-ui:createDialog': `import { modelOwner } from 'effectweb';
import { createDialog } from '@effectweb/base-ui';

export function cityDialog() {
  const owner = modelOwner({});
  const dialog = createDialog();
  owner.own(dialog.lifetime);
  return { source: owner.source, dialog, lifetime: owner };
}`,

  '@effectweb/shadcn:Button': `import { view } from 'effectweb';
import { Button } from '@effectweb/shadcn/button';

export const Reset = view<{ clear: () => void }>(({ clear }) => (
  <Button variant="outline" onClick={clear}>Clear filters</Button>
));`,

  '@effectweb/compiler/vite:effectweb': `import { defineConfig } from 'vite';
import { effectweb } from '@effectweb/compiler/vite';

export default defineConfig({ plugins: [effectweb()] });`,

  '@effectweb/lucide/dynamic:loadIcon': `import { loadIcon } from '@effectweb/lucide/dynamic';

export const cityIcon = loadIcon('map-pin');`,

  '@effectweb/tanstack-router:createRouter': `import { createRootRoute, createRouter } from '@effectweb/tanstack-router';

const routeTree = createRootRoute();
export const router = createRouter({ routeTree });`,
};
