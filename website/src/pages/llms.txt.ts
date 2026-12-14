import type { APIRoute } from 'astro';
import { site } from '../lib/data.mjs';

export const GET: APIRoute = async () => {
  const { pages } = await site();
  return new Response(
    '# EffectWeb\n\nTypeScript UI with Effect 4, immutable snapshots and JSX. Start with the coding agent guide and choose an API by task.\n\n' +
      pages.map((p) => `- [${p.title}](${p.url}index.md): ${p.description}`).join('\n'),
    { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
  );
};
