import { runInNewContext } from 'node:vm';
import { build } from 'vite/rolldown';

// Keep the host external so each fixture runs against the supplied runtime in isolation.
export async function executeModule(source: string, runtime: object, input = 'fixture.ts') {
  const { output } = await build({
    input,
    write: false,
    tsconfig: false,
    treeshake: false,
    transform: { target: 'es2022', jsx: { runtime: 'automatic', importSource: 'reference' } },
    plugins: [
      {
        name: 'test-module',
        resolveId: (id) => (id === input ? id : { id, external: true }),
        load: () => source,
      },
    ],
    output: { format: 'cjs' },
  });
  const module = { exports: {} as Record<string, unknown> };
  runInNewContext(output[0].code, { require: () => runtime, exports: module.exports, module });
  return module.exports;
}
