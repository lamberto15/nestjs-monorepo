import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

// A comment that cites documentation cites a page that exists: a docs/ page,
// or a module's README (apps/api/src/{core,iam,modules}/<name>/README.md).
const root = path.resolve(import.meta.dirname, '..');
const citation =
  /(?<![\w/-])(?:apps\/api\/src\/)?((?:core|iam|modules)\/[a-z-]+\/README\.md)|(?<![\w-])docs\/([a-z-]+\.md)/g;

it('every cited docs page and module README exists', () => {
  const files = execFileSync('git', ['ls-files', 'apps', 'packages'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) => /\.(ts|tsx|mjs|js|md)$/.test(file));
  const missing = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const [match, readme, page] of text.matchAll(citation)) {
      const target = readme ? path.join('apps/api/src', readme) : path.join('docs', page);
      if (!existsSync(path.join(root, target))) missing.push(`${file}: ${match}`);
    }
  }
  assert.deepEqual(missing, []);
});
