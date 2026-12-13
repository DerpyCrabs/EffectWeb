import { transformSync } from 'vite/rolldown/utils';

export function transpile(file, source) {
  const output = transformSync(file, source, {
    lang: 'ts',
    target: 'es2022',
    tsconfig: { compilerOptions: { verbatimModuleSyntax: true } },
  });
  if (output.errors.length) throw new AggregateError(output.errors, `Failed to transform ${file}`);
  return output.code;
}
