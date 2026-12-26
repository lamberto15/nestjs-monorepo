import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

// A comment that cites documentation cites a page that exists: a docs/ page,
// or a module's README (apps/api/src/{core,iam,modules}/<name>/README.md);
// and, when it names one (docs/identity.md, "Tenants"), a section of it.
const root = path.resolve(import.meta.dirname, '..');
/** The template itself has every module; only it has this folder. */
const template = existsSync(path.join(root, 'website'));
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const citation =
  /(?<![\w/-])(?:apps\/api\/src\/)?((?:core|iam|modules)\/[a-z-]+\/README\.md)|(?<![\w-])docs\/([a-z-]+\.md)/g;
const section =
  /(?:(?<![\w/-])(?:apps\/api\/src\/)?((?:core|iam|modules)\/[a-z-]+)(?:\/README\.md)?|(?<![\w-])(docs\/[a-z-]+\.md)|(?<![\w./-])(README\.md|records README))\)?,? \(?"([A-Z][^"]+)"/g;

const files = execFileSync(
  'git',
  ['ls-files', 'apps', 'packages', 'tools', 'docs', '*.md', '*.yaml', '.github'],
  { cwd: root, encoding: 'utf8' },
)
  .split('\n')
  .filter(
    (file) =>
      /\.(ts|tsx|mjs|js|md|yml|yaml)$/.test(file) &&
      !/^docs\/releases\/|\.test\.mjs$|pnpm-lock/.test(file) &&
      existsSync(path.join(root, file)),
  );

it('every cited docs page and module README exists', () => {
  const missing = [];
  for (const file of files) {
    for (const [match, readme, page] of read(file).matchAll(citation)) {
      const target = readme ? path.join('apps/api/src', readme) : path.join('docs', page);
      // A project removes modules, and an upgrade brings their mentions back.
      if (readme && !template && !existsSync(path.join(root, path.dirname(target)))) continue;
      if (!existsSync(path.join(root, target))) missing.push(`${file}: ${match}`);
    }
  }
  assert.deepEqual(missing, []);
});

/** The README of the module a file is in. */
function ownReadme(file) {
  for (let at = path.dirname(file); at !== '.'; at = path.dirname(at)) {
    if (existsSync(path.join(root, at, 'README.md'))) return path.join(at, 'README.md');
  }
}

it('every cited section is a heading of its page', () => {
  // A heading, numbered or not, or a list item's bold opening.
  const headings = (page) =>
    [...read(page).matchAll(/^(?:#+ (?:\d+\. )?|[-*\d. ]*\*\*)([^*\n]+)/gm)].map(([, text]) =>
      text.replaceAll('`', ''),
    );
  const missing = [];
  for (const file of files) {
    // A citation may be cut over two lines of a comment.
    const text = read(file).replace(/\s*\n\s*(?:\/\/|\*|#)?\s*/g, ' ');
    for (const [, module, docs, own, name] of text.matchAll(section)) {
      const page =
        docs ??
        (module && `apps/api/src/${module}/README.md`) ??
        (own === 'README.md' ? ownReadme(file) : 'apps/api/src/modules/records/README.md');
      if (!page || !existsSync(path.join(root, page))) continue;
      if (!headings(page).some((heading) => heading.startsWith(name.replaceAll('`', ''))))
        missing.push(`${file}: ${page}, "${name}"`);
    }
  }
  assert.deepEqual(missing, []);
});
