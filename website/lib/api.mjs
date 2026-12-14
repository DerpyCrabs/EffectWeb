import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from 'yuku';
import { examples } from './api-examples.mjs';
import { reasons } from './reasons.mjs';
import { apiCoverageProblems } from './api-coverage.mjs';

const upstream = {
  cn: 'https://github.com/shadcn-ui/cn',
  'class-variance-authority': 'https://cva.style/docs',
  '@tanstack/router-core': 'https://tanstack.com/router/latest/docs/framework/react/api/router',
  '@tanstack/history':
    'https://tanstack.com/router/latest/docs/framework/react/guide/history-types',
  '@tanstack/table-core': 'https://tanstack.com/table/latest/docs/api/overview',
  '@json-render/core': 'https://json-render.dev/docs',
  '@json-render/core/store-utils': 'https://json-render.dev/docs',
  '@lucide/icons': 'https://lucide.dev/icons/',
  '@lucide/icons/build': 'https://lucide.dev/guide/packages/lucide',
};
const repository = 'https://github.com/DerpyCrabs/EffectWeb/blob/main/';
export const modules = [
  ['base-ui', 'index', '@effectweb/base-ui', 'Headless parts with explicit controllers.'],
  ['shadcn', 'index', '@effectweb/shadcn', 'shadcn/ui components on native elements.'],
  ['runtime', 'index', 'effectweb', 'Everyday views, state, owned work and DOM access.'],
  [
    'runtime',
    'advanced',
    'effectweb/advanced',
    'Schema messages, adapter building blocks and custom render comparison.',
  ],
  [
    'runtime',
    'testing',
    'effectweb/testing',
    'Helpers for testing views, programs and cancellation.',
  ],
  [
    'runtime',
    'profiling',
    'effectweb/profiling',
    'Program history and opt-in performance profiling.',
  ],
  ['query', 'index', '@effectweb/query', 'Cached server data.'],
  [
    'compiler',
    'index',
    '@effectweb/compiler',
    'Compile JSX and read diagnostics from other build tools.',
  ],
  ['compiler', 'vite', '@effectweb/compiler/vite', 'The Vite plugin.'],
  [
    'compiler',
    'preset',
    '@effectweb/compiler/lint-preset',
    'The lint preset for JavaScript configuration files.',
  ],
  ['compiler', 'oxlint', '@effectweb/compiler/oxlint', 'The Oxlint plugin that the preset loads.'],
  ['tanstack-router', 'index', '@effectweb/tanstack-router', 'TanStack Router with typed links.'],
  [
    'tanstack-form',
    'index',
    '@effectweb/tanstack-form',
    'TanStack Form state as immutable snapshots.',
  ],
  [
    'tanstack-table',
    'index',
    '@effectweb/tanstack-table',
    'TanStack Table v9 state as immutable snapshots.',
  ],
  ['keycloak', 'index', '@effectweb/keycloak', 'Keycloak sign-in and token refresh.'],
  [
    'json-render',
    'index',
    '@effectweb/json-render',
    'Render JSON UI specs with your own components.',
  ],
  [
    'json-render',
    'schema',
    '@effectweb/json-render/schema',
    'The catalog schema for the JSON renderer.',
  ],
  ['lucide', 'types', '@effectweb/lucide/types', 'Props of Lucide icon views.'],
  ['lucide', 'dynamic', '@effectweb/lucide/dynamic', 'Load a Lucide icon chosen at runtime.'],
  ['lucide', 'build', '@effectweb/lucide/build', 'Lucide SVG builders, re-exported.'],
  ['lucide', 'data', '@effectweb/lucide/data', 'Raw Lucide icon geometry.'],
  ['antd-icons', 'attributes', '@effectweb/antd-icons/types', 'Props of Ant Design icon views.'],
];
// Reference pages, each listing one or more entry points. `categories` groups a single
// entry point's exports under topic headings; every export must appear in one.
/** @type {{ slug: string, section: string, title: string, description: string, entries: string[], categories?: [string, string[]][], internal?: boolean, icons?: boolean }[]} */
export const referencePages = [
  {
    slug: 'runtime',
    section: 'Runtime',
    title: 'effectweb',
    description:
      'Build JSX views, keep state with its owner and run Effects that stop when the feature closes.',
    entries: ['effectweb'],
    categories: [
      ['Views', ['view', 'View', 'Send', 'JSX']],
      ['Lists', ['list', 'entities', 'sequence', 'collection', 'Rows', 'Collection']],
      ['Components', ['component', 'ComponentOwner', 'FieldsPatch']],
      [
        'Controllers',
        [
          'modelOwner',
          'ownerController',
          'controllerView',
          'ModelOwner',
          'ModelFields',
          'ViewController',
          'ControllerLifetime',
          'ControllerHost',
          'viewWindow',
          'ControllerModel',
          'OwnedRun',
          'DisposableOwner',
          'Ownable',
        ],
      ],
      [
        'Async work',
        [
          'program',
          'RunPolicy',
          'RunKey',
          'Command',
          'byKey',
          'Subscription',
          'Subscriptions',
          'Transition',
          'ProgramEvent',
          'Program',
          'RunningProgram',
        ],
      ],
      ['Showing results', ['available', 'resourceError']],
      ['Sources', ['observe', 'mapSource', 'atomSource', 'clock', 'Source']],
      [
        'DOM',
        [
          'domMount',
          'domBinding',
          'composeMounts',
          'Portal',
          'DomMount',
          'DomMountInput',
          'DomLifetime',
          'DomMeasurement',
          'PortalProps',
        ],
      ],
      ['Mounting and services', ['mount', 'makeMount', 'errorBoundary', 'Mounted']],
    ],
  },
  {
    slug: 'advanced',
    section: 'Runtime',
    title: 'effectweb/advanced',
    description:
      'Connect an external store, share unchanged data or skip an expensive render after measuring it.',
    entries: ['effectweb/advanced'],
  },
  {
    slug: 'testing',
    section: 'Runtime',
    title: 'effectweb/testing',
    description:
      'Drive a view with test data, control when a request finishes and verify cancellation.',
    entries: ['effectweb/testing'],
  },
  {
    slug: 'profiling',
    section: 'Runtime',
    title: 'effectweb/profiling',
    description: 'Find the source of a slow update and inspect the messages that changed a model.',
    entries: ['effectweb/profiling'],
  },
  {
    slug: 'query',
    section: 'Data and UI',
    title: '@effectweb/query',
    description:
      'Share server data across views. Give each request an identity, decide how long it stays fresh and refresh it after edits.',
    entries: ['@effectweb/query'],
    categories: [
      [
        'Defining queries',
        ['query', 'queryGroup', 'Query', 'QueryKey', 'QueryGroup', 'QueryEncoding'],
      ],
      ['The cache', ['queryCache', 'QueryCache', 'QueryCacheOptions']],
      ['Reading queries', ['querySource', 'observeQuery', 'QueryResource']],
      [
        'Pagination',
        [
          'infiniteQuery',
          'infiniteResource',
          'fetchNextPage',
          'fetchPreviousPage',
          'InfiniteData',
          'InfiniteQuery',
          'InfiniteResource',
        ],
      ],
    ],
  },
  {
    slug: 'base-ui',
    section: 'Data and UI',
    title: '@effectweb/base-ui',
    description:
      'Compose unstyled controls with a shared handle for state, focus and keyboard interaction.',
    entries: ['@effectweb/base-ui'],
  },
  {
    slug: 'shadcn',
    section: 'Data and UI',
    title: '@effectweb/shadcn',
    description:
      'Build forms, menus and dialogs with native elements, EffectWeb state and Tailwind CSS.',
    entries: ['@effectweb/shadcn'],
  },
  {
    slug: 'compiler',
    section: 'Tooling and adapters',
    title: 'Compiler packages',
    description:
      'Compile JSX with Vite or a custom build tool and report diagnostics while editing.',
    entries: [
      '@effectweb/compiler',
      '@effectweb/compiler/vite',
      '@effectweb/compiler/lint-preset',
      '@effectweb/compiler/oxlint',
    ],
    internal: true,
  },
  {
    slug: 'integrations',
    section: 'Tooling and adapters',
    title: 'Integration packages',
    description: 'Connect routes, forms, tables, sign-in and model-generated UI to your views.',
    entries: [
      '@effectweb/tanstack-router',
      '@effectweb/tanstack-form',
      '@effectweb/tanstack-table',
      '@effectweb/keycloak',
      '@effectweb/json-render',
      '@effectweb/json-render/schema',
    ],
  },
  {
    slug: 'icons',
    section: 'Data and UI',
    title: 'Icon packages',
    description: 'Import one icon at build time or load a Lucide view by name with an Effect.',
    entries: [
      '@effectweb/lucide/types',
      '@effectweb/lucide/dynamic',
      '@effectweb/lucide/build',
      '@effectweb/lucide/data',
      '@effectweb/antd-icons/types',
    ],
    icons: true,
  },
];
export const apiSlug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
export function createApi(root, declarationsRoot) {
  // Report every missing description at once; the same check runs in the unit tests.
  const problems = apiCoverageProblems();
  if (problems.length) throw new Error(`API reference is incomplete:\n${problems.join('\n')}`);
  if (declarationsRoot === undefined)
    execFileSync(
      process.execPath,
      [
        path.join(root, '../node_modules/tsrs/bin/tsrs'),
        '-p',
        path.join(root, 'tsconfig.api.json'),
      ],
      { stdio: 'pipe' },
    );
  const covered = new Set(modules.map(([, , name]) => name));
  for (const name of [
    'effectweb/dom',
    'effectweb/jsx-runtime',
    'effectweb/jsx-dev-runtime',
    'effectweb/jsx',
    '@effectweb/compiler/oxlint-preset.json',
    '@effectweb/shadcn/theme.css',
    '@effectweb/shadcn/cn',
    '@effectweb/shadcn/*',
    '@effectweb/base-ui/*',
    '@effectweb/lucide/icons/*',
    '@effectweb/antd-icons/icons/*',
  ])
    covered.add(name);
  for (const pkg of new Set(modules.map(([name]) => name))) {
    const manifest = JSON.parse(
      readFileSync(path.join(root, '../packages', pkg, 'package.json'), 'utf8'),
    );
    for (const entry of Object.keys(manifest.exports)) {
      const name = entry === '.' ? manifest.name : manifest.name + entry.slice(1);
      // A package that documents its family modules as `name/*` covers each enumerated subpath.
      const wildcard = `${manifest.name}/*`;
      const familyModule = covered.has(wildcard) && name.startsWith(`${manifest.name}/`);
      if (!covered.has(name) && !familyModule)
        throw new Error(`Missing documentation for package entry: ${name}`);
    }
  }
  const cache = new Map();
  function read(file) {
    if (cache.has(file)) return cache.get(file);
    const text = readFileSync(file, 'utf8');
    const parsed = parse(text, { lang: 'dts' });
    if (parsed.diagnostics.length) throw new Error(`Cannot parse reference declarations: ${file}`);
    const declarations = new Map();
    for (const node of parsed.program.body) {
      const decl = node.declaration ?? node;
      if (decl.type === 'VariableDeclaration')
        for (const value of decl.declarations)
          declarations.set(value.id.name, [...(declarations.get(value.id.name) ?? []), node]);
      else if (decl.id?.name)
        declarations.set(decl.id.name, [...(declarations.get(decl.id.name) ?? []), node]);
    }
    const value = { text, program: parsed.program, comments: parsed.comments, declarations };
    cache.set(file, value);
    return value;
  }
  function localFile(file, name) {
    return path.resolve(path.dirname(file), name.replace(/\.js$/, '.d.ts'));
  }
  function resolveSymbol(file, name, seen = new Set()) {
    const key = file + ':' + name;
    if (seen.has(key)) return null;
    seen.add(key);
    const source = read(file);
    if (source.declarations.has(name)) return { file, name, nodes: source.declarations.get(name) };
    for (const node of source.program.body) {
      for (const spec of node.specifiers ?? []) {
        if ((spec.exported?.name ?? spec.exported?.value) !== name) continue;
        if (!node.source) return resolveSymbol(file, spec.local.name, seen);
        if (node.source.value.startsWith('.'))
          return resolveSymbol(localFile(file, node.source.value), spec.local.name, seen);
        return { external: node.source.value, name: spec.local.name };
      }
    }
    return null;
  }
  function exports(file) {
    const found = new Map();
    const source = read(file);
    for (const node of source.program.body) {
      if (node.type === 'ExportAllDeclaration') {
        if (node.source.value.startsWith('.'))
          for (const entry of exports(localFile(file, node.source.value))) found.set(...entry);
        else found.set(`* from ${node.source.value}`, { external: node.source.value, name: '*' });
      }
      if (node.type === 'ExportDefaultDeclaration')
        found.set('default', { file, name: 'default', nodes: [node] });
      if (node.type !== 'ExportNamedDeclaration') continue;
      const decl = node.declaration;
      if (decl?.id?.name) found.set(decl.id.name, resolveSymbol(file, decl.id.name));
      if (decl?.type === 'VariableDeclaration')
        for (const d of decl.declarations) found.set(d.id.name, resolveSymbol(file, d.id.name));
      for (const spec of node.specifiers ?? []) {
        const name = spec.exported.name ?? spec.exported.value;
        found.set(name, resolveSymbol(file, name));
      }
    }
    return [...found];
  }
  const usedExamples = new Set();
  const describe = (entries, [pkg, entry, importPath], symbols, level) => {
    const heading = '#'.repeat(level);
    let body = '';
    for (const [name, symbol] of symbols) {
      if (!symbol) throw new Error(`Unresolved public export ${importPath}:${name}`);
      body += `${heading} \`${name}\`\n\n`;
      if (symbol.external) {
        entries.push({ name, importPath, kind: 'Re-export' });
        body += `${reasons[name] ?? `Re-exported from \`${symbol.external}\`.`} [Upstream documentation](${upstream[symbol.external] ?? 'https://github.com/DerpyCrabs/EffectWeb'}).\n\n`;
        continue;
      }
      const source = read(symbol.file);
      const snippets = symbol.nodes.map((node) => source.text.slice(node.start, node.end));
      const first = symbol.nodes[0];
      const comment = source.comments
        .filter((c) => c.end <= first.start && source.text.slice(c.end, first.start).trim() === '')
        .at(-1);
      const doc = comment?.value
        ?.replace(/^\*|\*\/$/g, '')
        .split('\n')
        .map((l) => l.replace(/^\s*\* ?/, ''))
        .join('\n')
        .trim();
      // JSDoc can name an HTML element literally. Keep it as inline code in both
      // Markdown and HTML so an opening tag cannot swallow subsequent exports.
      const description = doc?.replace(/`[^`]*`|<\/?[a-zA-Z][\w-]*>/g, (text) =>
        text.startsWith('<') ? '`' + text + '`' : text,
      );
      const declaration = first.declaration ?? first;
      const isType = [
        'TSInterfaceDeclaration',
        'TSTypeAliasDeclaration',
        'TSModuleDeclaration',
      ].includes(declaration.type);
      const kind = isType
        ? 'Type'
        : declaration.type === 'TSDeclareFunction'
          ? 'Function'
          : 'Value';
      // A symbol re-exported from another workspace package keeps that package's rationale.
      const origin =
        declarationsRoot === undefined
          ? symbol.file.replaceAll('\\', '/').match(/packages\/([^/]+)\/src\//)?.[1]
          : path
              .relative(declarationsRoot, symbol.file)
              .replaceAll('\\', '/')
              .match(/^([^/]+)\/dist\//)?.[1];
      const originPath =
        origin === 'runtime' ? 'effectweb' : origin ? `@effectweb/${origin}` : undefined;
      const why =
        reasons[`${importPath}:${name}`] ??
        (originPath && reasons[`${originPath}:${name}`]) ??
        reasons[name] ??
        description;
      if (!why && !isType) throw new Error(`Missing API rationale: ${importPath}:${name}`);
      entries.push({ name, importPath, kind, description: why });
      if (why) body += why + '\n\n';
      const exampleKey = `${importPath}:${name}`;
      if (examples[exampleKey]) {
        body += '```tsx\n' + examples[exampleKey] + '\n```\n\n';
        usedExamples.add(exampleKey);
      }
      body +=
        '<details class="api-signature"><summary>Signature</summary>\n\n```ts\n' +
        snippets.join('\n') +
        '\n```\n\n</details>\n\n';
      const deps = new Set();
      for (const token of snippets.join('\n').matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) {
        if (token[0] === symbol.name || deps.has(token[0])) continue;
        const declarations = source.declarations.get(token[0]);
        if (declarations && !declarations[0].type.startsWith('Export')) deps.add(token[0]);
      }
      if (deps.size)
        body +=
          '<details class="api-signature"><summary>Related types</summary>\n\n```ts\n' +
          [...deps]
            .map((n) =>
              source.declarations
                .get(n)
                .map((d) => source.text.slice(d.start, d.end))
                .join('\n'),
            )
            .join('\n\n') +
          '\n```\n\n</details>\n\n';
      let relative = path
        .relative(declarationsRoot ?? path.join(root, '.api'), symbol.file)
        .replaceAll('\\', '/')
        .replace(/\.d\.ts$/, '.ts');
      if (declarationsRoot !== undefined)
        relative = relative.replace(/^([^/]+)\/dist\//, '$1/src/');
      if (relative.startsWith('..')) relative = `${pkg}/src/${entry}.ts`;
      if (
        !existsSync(path.join(root, '../packages', relative)) &&
        existsSync(path.join(root, '../packages', relative + 'x'))
      )
        relative += 'x';
      const implementation = existsSync(path.join(root, '../packages', relative))
        ? `packages/${relative}`
        : `scripts/build-${pkg}.mjs`;
      if (!existsSync(path.join(root, '..', implementation)))
        throw new Error(`Missing implementation link: ${implementation}`);
      body += `<p class="api-source"><a href="${repository}${implementation}">Source</a></p>\n\n`;
    }
    return body;
  };
  const notes = {
    '@effectweb/base-ui':
      'For a dialog, [create a handle](#createdialog), give it to the [trigger](#dialogtrigger) and [popup](#dialogpopup), then dispose it with the owner. See [the complete dialog](/docs/base-ui/#handles-and-parts) or [browse component families](/docs/base-ui/#families).',
    'effectweb/testing':
      'Use [renderView](#renderview) to inspect a view, [controlledEffect](#controlledeffect) to hold a request open or [testHost](#testhost) to drive a program. [Run a cancellation test](/docs/agents/#verify-the-request-order).',
    'effectweb/profiling':
      'Enable development profiling before starting a capture. [Read a profile](/docs/profiling/#read-the-report) or [inspect message history](/docs/profiling/#inspect-a-program-and-travel-through-history).',
    'effectweb/advanced':
      'Start with [projectionSource](#projectionsource) for a mutable store. For expensive views, [profile the interaction](/docs/profiling/) before adding [memoView](#memoview).',
    '@effectweb/query':
      'Define a [query](#query), give it a [cache](#querycache) and subscribe in a view with [querySource](#querysource). [Show a loading state](/docs/queries/#show-the-result).',
    '@effectweb/shadcn':
      'Start with a [button](#button) or a [settings dialog](/docs/shadcn/#a-settings-dialog). Family modules such as `@effectweb/shadcn/button` export the same components. `@effectweb/shadcn/cn` exports the class helpers. Import `@effectweb/shadcn/theme.css` after Tailwind and include the package in Tailwind’s sources; see [shadcn/ui components](/docs/shadcn/).',
    '@effectweb/compiler':
      'For a Vite app, use the [plugin](#effectweb) and the [lint preset](/docs/compiler/#lint-setup). Use [compile](#compile) when integrating a different build tool.',
    '@effectweb/tanstack-router':
      'Start with [createRouter](#createrouter), then [mount the router](#mountrouter). For model-generated views, jump to the [JSON renderer](#renderer).',
    '@effectweb/lucide/types':
      'For a fixed icon, use a [per-icon import](/docs/integrations/#icons). When the name arrives at runtime, use [loadIcon](#loadicon).',
    '@effectweb/compiler/lint-preset':
      'For JSON configuration, extend `./node_modules/@effectweb/compiler/dist/oxlint-preset.json` instead.',
    '@effectweb/tanstack-table':
      'Targets TanStack Table v9. Use the installed core declarations for version-specific options.',
  };
  const declarationFile = (pkg, entry) => {
    if (declarationsRoot !== undefined)
      return path.join(declarationsRoot, pkg, 'dist', entry + '.d.ts');
    const file = path.join(root, '.api', pkg, 'src', entry + '.d.ts');
    return existsSync(file) ? file : path.join(root, '../packages', pkg, 'dist', entry + '.d.ts');
  };
  const symbolsOf = ([pkg, entry, importPath]) => {
    const file = declarationFile(pkg, entry);
    const typeOnlyEntry = importPath.endsWith('/types');
    return exports(file).filter(([, symbol]) => {
      if (!typeOnlyEntry || symbol?.external) return true;
      const declaration = symbol?.nodes[0]?.declaration ?? symbol?.nodes[0];
      return ['TSInterfaceDeclaration', 'TSTypeAliasDeclaration'].includes(declaration?.type);
    });
  };
  const intro = (module) => {
    const importPath = module[2];
    let text = `Import from \`${importPath}\`.`;
    if (importPath.endsWith('/types')) text += ' Types only: use `import type`.';
    if (notes[importPath]) text += ' ' + notes[importPath];
    return text + '\n\n';
  };
  const pages = referencePages.map((spec) => {
    const entries = [];
    const selected = spec.entries.map((name) => {
      const module = modules.find(([, , importPath]) => importPath === name);
      if (!module) throw new Error(`Unknown reference entry: ${name}`);
      return module;
    });
    let body = '';
    if (selected.length === 1 && spec.categories) {
      const [module] = selected;
      const symbols = new Map(symbolsOf(module));
      const listed = spec.categories.flatMap(([, names]) => names);
      for (const name of symbols.keys())
        if (!listed.includes(name)) throw new Error(`Uncategorized export ${module[2]}:${name}`);
      if (spec.slug !== 'runtime') body += intro(module);
      for (const [category, names] of spec.categories) {
        for (const name of names)
          if (!symbols.has(name)) throw new Error(`Unknown export ${module[2]}:${name}`);
        body +=
          `## ${category}\n\n` +
          describe(
            entries,
            module,
            names.map((name) => [name, symbols.get(name)]),
            3,
          );
      }
    } else if (selected.length === 1) {
      body += intro(selected[0]) + describe(entries, selected[0], symbolsOf(selected[0]), 2);
    } else {
      for (const module of selected)
        body +=
          `## ${module[2]}\n\n${module[3]} ${intro(module)}` +
          describe(entries, module, symbolsOf(module), 3);
    }
    if (spec.icons)
      body +=
        '## Per-icon modules\n\n`@effectweb/lucide/icons/<name>` and `@effectweb/antd-icons/icons/<Name>` each export one icon view as the default export. Lucide modules also export `iconNode` and `viewBox`. There is no root import with every icon. See [Integrations](/docs/integrations/#icons) for usage.\n\n';
    if (spec.internal) {
      body +=
        '## Internal entry points\n\nThese exist for compiled code and TypeScript. Do not import them in application code; the lint preset rejects imports of `effectweb/dom` and the JSX runtime.\n\n';
      for (const entry of ['dom', 'jsx-runtime', 'jsx']) {
        const file = declarationFile('runtime', entry);
        body += `### effectweb/${entry}\n\n`;
        body +=
          entry === 'dom'
            ? 'The DOM operations that compiled JSX calls.'
            : entry === 'jsx'
              ? 'The JSX namespace: intrinsic HTML and SVG attributes, events and component types. Import the `JSX` type from `effectweb` when typing children.'
              : 'Support for the standard automatic JSX transform. `effectweb/jsx-dev-runtime` points to the same module.';
        body += ` [Source](${repository}packages/runtime/src/${entry}.ts). Exports: ${exports(file)
          .map(([name]) => `\`${name}\``)
          .join(', ')}.\n\n`;
      }
      body +=
        '### Native compiler packages\n\nThe five `@effectweb/native-*` packages contain the compiler binary for each platform and are installed as optional dependencies. They have no JavaScript API.\n\n';
    }
    return {
      entries,
      section: spec.section,
      title: spec.title,
      description: spec.description,
      group: 'API reference',
      url: `/docs/api-${spec.slug}/`,
      body,
      source:
        selected.length === 1
          ? existsSync(
              path.join(root, '../packages', selected[0][0], 'src', selected[0][1] + '.ts'),
            )
            ? `packages/${selected[0][0]}/src/${selected[0][1]}.ts`
            : `scripts/build-${selected[0][0]}.mjs`
          : 'website/lib/api.mjs',
    };
  });
  for (const key of Object.keys(examples)) {
    if (!usedExamples.has(key)) throw new Error(`No public export for example ${key}`);
  }
  return { pages };
}
