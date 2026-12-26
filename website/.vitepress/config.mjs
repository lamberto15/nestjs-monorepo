import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vitepress';
import { renderMermaidSVG } from 'beautiful-mermaid';
import llms from 'vitepress-plugin-llms';
import {
  catalog,
  fileOf,
  linkOf,
  pageOf,
  read,
  REPOSITORY,
  ROOT,
  SECTIONS,
  slugify,
  titleOf,
} from './pages.mjs';
import { EXPLORER_PAGE, routesPage } from './routes.mjs';
import { settingsPage } from './settings.mjs';

const SITE = 'https://lamberto15.github.io';
const BASE = '/nestjs-monorepo/';
const DESCRIPTION =
  'A NestJS 12 template for business applications: multi-tenant, with sign-in, permissions, records, background work and a web app, as modules you keep or delete.';

const { version } = JSON.parse(read('template.json'));

// The API's document, under the name of this project and not of a copy's
// (src/core/http/openapi.ts has the placeholder).
const openapi = JSON.parse(read('packages/api-client/openapi.json'));
openapi.info = { title: 'nestjs-monorepo API', version };

const versions = globSync('docs/releases/[0-9]*.md', { cwd: ROOT })
  .map((file) => path.basename(file, '.md'))
  .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));

// What the code generates already, as pages (git-ignored).
const generated = path.join(ROOT, 'website/generated');
mkdirSync(generated, { recursive: true });
writeFileSync(
  path.join(generated, 'settings.md'),
  settingsPage(read('apps/api/env.example')),
);
writeFileSync(
  path.join(generated, 'api-reference.md'),
  routesPage(openapi, `${SITE}${BASE}api/`),
);
writeFileSync(
  path.join(generated, 'releases.md'),
  `---
editLink: false
---

# Releases

What each release changes, breaks and asks of a project that merges it. How to take one: [upgrading](../../docs/upgrading.md). Releases up to 0.9.0 have no notes.

${versions.map((each) => `- [${each}](../../docs/releases/${each}.md)`).join('\n')}
`,
);

const item = (name) => ({ text: titleOf(fileOf(name)), link: `/${name}` });

const files = globSync('**/*.md', {
  cwd: ROOT,
  exclude: (name) => /^(node_modules|dist|dist-dev|\.git)$/.test(name),
});
/** A link in the `.md` of a page: to the other's `.md`, or to the page when it has none (the release notes). */
const markdownLink = (outDir, from, href) => {
  const [page, anchor] = linkOf(from, href).split('#');
  if (!page.startsWith('/')) return linkOf(from, href);
  const file = `${page.slice(1)}.md`;
  const to = existsSync(path.join(outDir, file)) ? file : page.slice(1);
  return `${SITE}${BASE}${to}${anchor ? `#${anchor}` : ''}`;
};

/** A Mermaid diagram as GitHub draws it, drawn here at build: no script on the page, and the site's colours. */
const drawing = (code) =>
  renderMermaidSVG(code, {
    transparent: true,
    font: 'inherit',
    bg: 'var(--vp-c-bg)',
    fg: 'var(--vp-c-text-1)',
    muted: 'var(--vp-c-text-2)',
    line: 'var(--vp-c-text-3)',
    accent: 'var(--vp-c-text-2)',
    surface: 'var(--vp-c-bg-soft)',
    border: 'var(--vp-c-border)',
  })
    .replace(/@import[^;]*;/, '') // Google Fonts: the site asks nobody else.
    .replace(/font-family: '?inherit'?[^;]*;/g, 'font-family: inherit;')
    .replace('<svg ', '<svg role="img" aria-label="Diagram; the text says the same" ');

export default defineConfig({
  title: 'nestjs-monorepo',
  description: DESCRIPTION,
  lang: 'en-US',
  base: BASE,
  srcDir: '..',
  outDir: 'dist',
  cleanUrls: true,
  // Everything that is no page: the site's own index and generated pages, the
  // guides, the modules' READMEs and the two policies are.
  srcExclude: files.filter((file) => !pageOf(file)).concat('**/node_modules/**'),
  rewrites: (file) => pageOf(file) ?? file,
  head: [
    // What a chat or a social site shows of a link to the site.
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'nestjs-monorepo' }],
    ['meta', { property: 'og:image', content: `${SITE}${BASE}social.png` }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    [
      'style',
      {},
      `.diagram { overflow-x: auto; margin: 16px 0; } .diagram svg { max-width: 100%; height: auto; margin: 0 auto; }
html.dark .light-only, html:not(.dark) .dark-only { display: none; }
.VPHome .vp-doc img { margin-top: 32px; }
.vp-doc img { border: 1px solid var(--vp-c-divider); border-radius: 8px; }`,
    ],
  ],
  sitemap: { hostname: SITE + BASE },
  // A page's first paragraph is what a search result says of it.
  transformPageData(page) {
    const [, first] = /^# .+\n+([^#\n|`<!-].*)/m.exec(read(page.filePath)) ?? [];
    if (first) page.description = first.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '');
  },
  transformHead: ({ pageData, title, description }) => [
    ['meta', { property: 'og:title', content: title }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { property: 'og:url', content: `${SITE}${BASE}${pageData.relativePath.replace(/(index)?\.md$/, '')}` }],
  ],
  ignoreDeadLinks: 'localhostLinks',
  markdown: {
    // The files are GitHub's Markdown: `<name>` and `{{ value }}` are text.
    html: false,
    anchor: { slugify },
    config(md) {
      const { fence, image } = md.renderer.rules;
      md.renderer.rules.fence = (tokens, at, ...rest) =>
        tokens[at].info.trim() === 'mermaid'
          ? `<div class="diagram" v-html="${md.utils.escapeHtml(JSON.stringify(drawing(tokens[at].content)))}"></div>\n`
          : fence(tokens, at, ...rest);
      // `x-light.webp` with an `x-dark.webp` next to it: the one of the reader's theme.
      md.renderer.rules.image = (tokens, at, options, env, self) => {
        const light = image(tokens, at, options, env, self);
        const src = tokens[at].attrGet('src');
        const dark = src.replace('-light.', '-dark.');
        if (dark === src || !existsSync(path.resolve(path.dirname(env.realPath ?? env.path), dark))) return light;
        return light.replace('<img', '<img class="light-only"') + light.replace('<img', '<img class="dark-only"').replace(/-light\./, '-dark.');
      };
      md.renderer.rules.code_inline = (tokens, at, _options, _env, self) =>
        `<code v-pre${self.renderAttrs(tokens[at])}>${md.utils.escapeHtml(tokens[at].content)}</code>`;
      // The marks of what a new project does not get (tools/starter/starter.mjs).
      md.core.ruler.before('normalize', 'template-only', (state) => {
        state.src = state.src.replace(/ *<!-- template-only.*?-->/g, '');
      });
      md.core.ruler.push('repository-links', ({ tokens, env }) => {
        // `path` is the page's address when it is rewritten; `realPath` is the file.
        const from = path.relative(ROOT, env.realPath ?? env.path);
        for (const token of tokens.flatMap(({ children }) => children ?? [])) {
          if (token.type === 'link_open')
            token.attrSet('href', linkOf(from, token.attrGet('href')));
        }
      });
    },
  },
  vite: {
    plugins: [
      // The pages are outside this folder, where `vue` does not resolve: the
      // server build leaves it to where its output runs, inside it.
      {
        name: 'vue-from-here',
        enforce: 'pre',
        resolveId: (id, _importer, { ssr }) =>
          ssr && /^vue(\/|$)/.test(id) ? { id, external: true } : null,
      },
      llms({
        domain: SITE,
        title: 'nestjs-monorepo',
        description: DESCRIPTION,
        // Old release notes would only tell an agent what is no longer so.
        ignoreFiles: ['docs/releases/**'],
        // The index and a file per page are what an agent reads.
        generateLLMsFullTxt: false,
        // A hidden <div>, which these pages would show as text (`html: false`).
        injectLLMHint: false,
      }),
    ],
    build: { chunkSizeWarningLimit: 4000 },
  },
  buildEnd({ outDir }) {
    copyFileSync(path.join(ROOT, 'docs/images/social.png'), path.join(outDir, 'social.png'));
    const api = path.join(outDir, 'api');
    mkdirSync(api, { recursive: true });
    writeFileSync(path.join(api, 'openapi.json'), JSON.stringify(openapi));
    writeFileSync(path.join(api, 'index.html'), EXPLORER_PAGE);
    copyFileSync(
      path.join(ROOT, 'website/node_modules/@scalar/api-reference/dist/browser/standalone.js'),
      path.join(api, 'scalar.js'),
    );
    // The plugin leaves the base out of the links of a nested sidebar group.
    const index = path.join(outDir, 'llms.txt');
    const links = readFileSync(index, 'utf8').replaceAll(
      new RegExp(`\\]\\(${SITE}/(?!${BASE.slice(1)})`, 'g'),
      `](${SITE}${BASE}`,
    );
    for (const [, page] of links.matchAll(/\]\(https:\/\/[^/]+\/[^/]+\/([^)#]+)/g))
      if (!existsSync(path.join(outDir, page))) throw new Error(`llms.txt: no page ${page}`);
    writeFileSync(index, links);
    // The .md of each page links to the .md of the others.
    for (const from of files) {
      const file = path.join(outDir, pageOf(from) ?? '');
      if (!file.endsWith('.md') || !existsSync(file)) continue;
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace(
          // Code stays as it is.
          /```[\s\S]*?```|`[^`\n]*`|\]\(([^)\s]+)\)/g,
          (text, href) => (href ? `](${markdownLink(outDir, from, href)})` : text),
        ),
      );
    }
  },
  themeConfig: {
    search: { provider: 'local' },
    nav: [
      { text: 'Docs', link: '/introduction', activeMatch: '^/(?!modules|core/|iam/|releases)' },
      { text: 'Modules', link: '/modules', activeMatch: '^/(modules|core/|iam/)' },
      { text: 'AI', link: '/ai-assisted-development' },
      { text: version, link: `/releases/${version}` },
    ],
    sidebar: [
      ...Object.entries(SECTIONS).map(([text, names]) =>
        names.length === 1 ? item(names[0]) : { text, collapsed: false, items: names.map(item) },
      ),
      {
        text: 'Modules',
        link: '/modules',
        collapsed: false,
        items: catalog().map(({ text, modules }) => ({
          text,
          collapsed: true,
          items: modules.map(({ level, name }) => ({ text: name, link: `/${level}/${name}` })),
        })),
      },
    ],
    outline: { level: [2, 3] },
    socialLinks: [{ icon: 'github', link: REPOSITORY }],
    editLink: {
      text: 'Edit this page on GitHub',
      pattern: `${REPOSITORY}/edit/main/:path`,
    },
    footer: { message: `MIT licensed. These pages describe release ${version}.` },
  },
});
