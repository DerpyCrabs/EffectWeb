import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createApi } from './api.mjs';
import { format } from 'oxfmt';

export async function createContent(root, declarationsRoot) {
  const pages = [];
  const file = async (slug, title, description, group) => {
    pages.push({
      url: `/docs/${slug}/`,
      title,
      description,
      group,
      body: await readFile(path.join(root, 'content', slug + '.md'), 'utf8'),
      source: `website/content/${slug}.md`,
    });
  };
  const start = 'Start here';
  await file(
    'getting-started',
    'Getting started',
    'Set up Vite and TypeScript, mount a counter and check your first JSX view.',
    start,
  );
  await file(
    'agents',
    'Coding agents',
    'Give an agent the right API, a concrete task and a test for overlapping requests.',
    start,
  );
  await file(
    'why-effectweb',
    'Why EffectWeb',
    'Decide whether the ownership model fits your UI, team and deployment target.',
    start,
  );
  await file(
    'concepts',
    'Core concepts',
    'Follow an action from a button click to an immutable snapshot and a DOM update.',
    start,
  );
  await file(
    'choosing-apis',
    'Choose an API',
    'Start with a UI task and find the smallest API that covers it.',
    start,
  );
  await file(
    'from-react',
    'Coming from React',
    'Translate props, local state, effects and list keys into EffectWeb.',
    start,
  );

  const ui = 'Building views';
  await file(
    'views',
    'Views and JSX',
    'Turn a snapshot into JSX and send an action back to the owner.',
    ui,
  );
  await file(
    'lists',
    'Lists and identity',
    'Keep focus, drafts and local state on the right row when a list changes.',
    ui,
  );
  await file(
    'components',
    'Components',
    'Give each placement its own fields or message handler.',
    ui,
  );
  await file(
    'forms',
    'Forms',
    'Handle controlled inputs, validation and larger forms with TanStack Form.',
    ui,
  );
  await file(
    'dom',
    'DOM bindings',
    'Focus an input or attach a widget for as long as its element exists.',
    ui,
  );
  await file(
    'dom-measurement',
    'DOM measurements',
    'Read geometry across bindings before writing layout changes.',
    ui,
  );

  const data = 'State and Effects';
  await file(
    'controllers',
    'Controllers',
    'Share a model and named actions across the views of a feature.',
    data,
  );
  await file(
    'tasks',
    'Async work',
    'Choose which requests run, display their results and stop work on disposal.',
    data,
  );
  await file(
    'queries',
    'Server data',
    'Share requests across views, cache responses and invalidate them after edits.',
    data,
  );
  await file(
    'live',
    'Live data',
    'Refresh a list without losing row identity or the reader’s place.',
    data,
  );
  await file(
    'services',
    'App setup',
    'Mount the app in an Effect scope, provide services and handle render failures.',
    data,
  );

  const packages = 'UI packages';
  await file(
    'base-ui',
    'Headless Base UI',
    'Share a controller between unstyled triggers, panels and controls.',
    packages,
  );
  await file(
    'shadcn',
    'shadcn/ui',
    'Install styled components or copy their source into your project.',
    packages,
  );
  await file(
    'integrations',
    'Integrations',
    'Connect routes, forms, tables, authentication, JSON-driven UI and icons.',
    packages,
  );

  const tools = 'Testing and tools';
  await file(
    'testing',
    'Testing',
    'Test views, messages and request races by controlling when work completes.',
    tools,
  );
  await file(
    'profiling',
    'Profiling for agents',
    'Trace one interaction to the views, projections and DOM operations it triggered.',
    tools,
  );
  await file(
    'compiler',
    'Compiler and lint',
    'Configure JSX compilation and resolve diagnostics by code.',
    tools,
  );
  const api = createApi(root, declarationsRoot);
  for (const page of api.pages) {
    const blocks = [...page.body.matchAll(/```ts\n([\s\S]*?)```/g)];
    for (const block of blocks) {
      const formatted = await format('reference.ts', block[1], {
        printWidth: 76,
        singleQuote: true,
      });
      if (formatted.errors.length) throw new Error(`Invalid declaration in ${page.title}`);
      page.body = page.body.replace(block[0], '```ts\n' + formatted.code + '```');
    }
  }
  pages.push(...api.pages);
  return pages;
}
