// Which of the repository's Markdown files are pages of the site, and where.
// The site has no text of its own but its home page: a page is the file the
// repository, its adopters and their coding agents read.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '../..');
export const REPOSITORY = 'https://github.com/lamberto15/nestjs-monorepo';

/** The sidebar, in reading order: the pages' addresses, by section. */
export const SECTIONS = {
  Start: ['introduction', 'quickstart', 'guided-tour', 'first-feature', 'getting-started'],
  Concepts: [
    'architecture',
    'request-lifecycle',
    'tenancy',
    'identity',
    'records',
    'background-work',
  ],
  Guides: [
    'adding-a-feature',
    'extending',
    'removing-a-module',
    'web-app',
    'migrations',
    'testing',
    'development',
    'upgrading',
  ],
  'AI-assisted development': ['ai-assisted-development'],
  Production: [
    'deployment',
    'production-checklist',
    'security',
    'scaling',
    'sizing',
    'observability',
    'backup-and-restore',
    'encryption-keys',
    'moving-a-tenant',
    'ci',
  ],
  Reference: ['commands', 'settings', 'api-conventions', 'api-reference'],
  Help: ['faq', 'troubleshooting', 'pitfalls', 'releases', 'contributing', 'security-policy', 'decisions'],
};

const RULES = [
  [/^website\/index\.md$/, () => 'index.md'],
  // Written by config.mjs from what the code generates.
  [/^website\/generated\/([^/]+)\.md$/, (name) => `${name}.md`],
  [/^docs\/releases\/(\d[^/]*)\.md$/, (version) => `releases/${version}.md`],
  [/^docs\/([^/]+)\.md$/, (name) => `${name}.md`],
  [/^(CONTRIBUTING|SECURITY)\.md$/, (name) => `${POLICIES[name]}.md`],
  [
    /^apps\/api\/src\/(core|iam|modules)\/([^/]+)\/README\.md$/,
    (level, name) => `${level}/${name}.md`,
  ],
  [/^apps\/api\/src\/(cli|demo)\/README\.md$/, (name) => `${name}.md`],
];
const POLICIES = { CONTRIBUTING: 'contributing', SECURITY: 'security-policy' };

/** A heading's anchor, as GitHub makes it: one link works in both places. */
export const slugify = (text) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');

/** The file behind a sidebar address (`tenancy`: `docs/tenancy.md`). */
export const fileOf = (name) =>
  ({
    contributing: 'CONTRIBUTING.md',
    'security-policy': 'SECURITY.md',
    settings: 'website/generated/settings.md',
    releases: 'website/generated/releases.md',
    'api-reference': 'website/generated/api-reference.md',
  })[name] ?? `docs/${name}.md`;

/** A file's page (`docs/tenancy.md`: `tenancy.md`), or undefined: it has none. */
export function pageOf(file) {
  for (const [pattern, to] of RULES) {
    const match = pattern.exec(file);
    if (match) return to(...match.slice(1));
  }
}

/** Where a link of `from` goes on the site: a page, or the file on GitHub. */
export function linkOf(from, href) {
  if (/^([a-z][a-z+.-]*:|#|\/)/i.test(href)) return href;
  const [file, anchor] = href.split('#');
  const target = path.posix.join(path.posix.dirname(from), file);
  if (!existsSync(path.join(ROOT, target))) throw new Error(`${from} links to ${href}: no such file`);
  const page = pageOf(target);
  const to = page
    ? `/${page.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '')}`
    : `${REPOSITORY}/blob/main/${target}`;
  return anchor ? `${to}#${anchor}` : to;
}

export const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
export const titleOf = (file) => /^# (.+)$/m.exec(read(file))?.[1].replaceAll('`', '');

/**
 * The module catalog (docs/modules.md), by its headings:
 * `[{ text: 'Records', modules: [{ level, name, summary }] }]`.
 */
export function catalog() {
  const groups = [];
  for (const line of read('docs/modules.md').split('\n')) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) groups.push({ text: heading[1], modules: [] });
    const item =
      /^- \[([^\]]+)\]\(\.\.\/apps\/api\/src\/(core|iam|modules)\/([^/]+)\/README\.md\): (.+)$/.exec(line);
    if (item) groups.at(-1).modules.push({ level: item[2], name: item[3], summary: item[4] });
  }
  return groups.filter((group) => group.modules.length);
}
