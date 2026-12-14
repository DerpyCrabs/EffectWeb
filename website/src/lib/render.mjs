import MarkdownIt from 'markdown-it';
import { createHighlighter } from 'shiki';

export const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Markdown-it with Shiki highlighting, heading ids and the site's code block toolbar. */
export async function createRenderer() {
  const highlighter = await createHighlighter({
    themes: ['github-light', 'github-dark'],
    langs: ['tsx', 'typescript', 'javascript', 'json', 'bash', 'html', 'css'],
  });
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    highlight(code, lang) {
      lang = lang.split(/\s+/)[0];
      // `// @hide` lines are type-checked by test:docs but not shown.
      code = code
        .split('\n')
        .filter((line) => !line.trimEnd().endsWith('// @hide'))
        .join('\n');
      const language = { ts: 'typescript', js: 'javascript', sh: 'bash' }[lang] ?? lang;
      const highlighted = highlighter.codeToHtml(code.trimEnd(), {
        lang: highlighter.getLoadedLanguages().includes(language) ? language : 'text',
        themes: { light: 'github-light', dark: 'github-dark' },
      });
      return `<div class="code-block"><div class="code-toolbar"><span>${escape(lang || 'text')}</span><button class="copy-code" type="button" aria-label="Copy code">Copy</button></div>${highlighted}</div>`;
    },
  });
  md.renderer.rules.fence = (tokens, index) =>
    md.options.highlight(tokens[index].content, tokens[index].info.trim(), '');
  md.renderer.rules.heading_open = (tokens, idx, _options, env, self) => {
    const title = tokens[idx + 1].content.replaceAll('`', '');
    const base = slug(title);
    env.ids ??= new Map();
    const count = (env.ids.get(base) ?? 0) + 1;
    env.ids.set(base, count);
    const id = count === 1 ? base : `${base}-${count}`;
    tokens[idx].attrSet('id', id);
    const heading = { id, title };
    if (tokens[idx].tag === 'h2') env.headings?.push(heading);
    if (tokens[idx].tag === 'h3') env.subheadings?.push(heading);
    const entry = env.entries?.[env.entryIndex];
    if (entry && tokens[idx + 1].content === '`' + entry.name + '`') {
      env.entryIndex++;
      heading.entry = entry;
      tokens[idx].attrSet('class', 'api-symbol');
      tokens[idx].attrSet('data-module', entry.importPath);
      tokens[idx].meta = entry;
      return (
        self.renderToken(tokens, idx, _options) +
        `<a href="#${id}" aria-label="Link to ${escape(title)}">`
      );
    }
    return self.renderToken(tokens, idx, _options);
  };
  md.renderer.rules.heading_close = (tokens, idx, options, env, self) => {
    const entry = tokens[idx - 2].meta;
    const close = self.renderToken(tokens, idx, options);
    if (!entry) return close;
    let suffix = `</a><span class="symbol-kind">${entry.kind}</span>`;
    if (entry.kind !== 'Re-export' && entry.name !== 'default') {
      const type = entry.kind === 'Type' ? 'type ' : '';
      const statement = `import ${type}{ ${entry.name} } from '${entry.importPath}';`;
      suffix += `<button type="button" class="copy-import" data-import="${escape(statement)}" title="${escape(statement)}" aria-label="Copy import for ${escape(entry.name)}">Copy import</button>`;
    }
    return suffix + close;
  };
  return {
    /** Render a page body; returns its HTML and the h2/h3 headings for the contents list. */
    page(body, entries) {
      const env = { headings: [], subheadings: [], entries, entryIndex: 0 };
      const html = md.render(body, env);
      if (entries && env.entryIndex !== entries.length)
        throw new Error(`Missing reference heading for ${entries[env.entryIndex].name}`);
      return { html, headings: env.headings, subheadings: env.subheadings };
    },
    /** Render one code block. */
    code: (value, lang = 'tsx') => md.render(`\n\`\`\`${lang}\n${value}\n\`\`\`\n`),
  };
}
