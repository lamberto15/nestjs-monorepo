import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { starter, withoutTemplateOnly } from './starter.mjs';

describe('the clean copy of a release', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'starter-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const run = spawnSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const release = (version) => {
    put('template.json', `{ "version": "${version}" }\n`);
    git('add', '.');
    git('commit', '-q', '-m', `chore(release): ${version}`);
    return starter(root);
  };
  git('init', '-q', '-b', 'main');
  put('README.md', '# The template\n');
  put('tools/starter/project-readme.md', '# The project\n');
  put('website/index.md', 'site\n');
  put('website.md', 'not in the folder\n');
  put('PORTING.md', 'history\n');
  put(
    'AGENTS.md',
    'a\n\n<!-- template-only begin -->\n\nb\n\n<!-- template-only end -->\n',
  );
  put('docs/a.md', '![](images/used.webp)\n');
  put('docs/images/used.webp', '1');
  put('docs/images/unused.webp', '2');
  put(
    'pnpm-lock.yaml',
    'importers:\n\n  packages/create-nestjs-monorepo: {}\n\n  packages/ui: {}\n',
  );

  it('has one commit per release, without what only the template uses', () => {
    assert.equal(release('0.1.0'), 'template/v0.1.0');
    assert.deepEqual(
      git('ls-tree', '-r', '--name-only', 'template/v0.1.0').split('\n'),
      [
        'AGENTS.md',
        'README.md',
        'docs/a.md',
        'docs/images/used.webp',
        'pnpm-lock.yaml',
        'template.json',
        'website.md',
      ],
    );
    assert.equal(git('show', 'template/v0.1.0:README.md'), '# The project');
    assert.equal(git('show', 'template/v0.1.0:AGENTS.md'), 'a');
    assert.equal(
      git('show', 'template/v0.1.0:pnpm-lock.yaml'),
      'importers:\n\n  packages/ui: {}',
    );
    put('docs/b.md', 'b\n');
    assert.equal(release('0.2.0'), 'template/v0.2.0');
    assert.equal(
      git('log', '--format=%s', 'starter'),
      'chore: nestjs-monorepo 0.2.0\nchore: nestjs-monorepo 0.1.0',
    );
    // The work tree, the index and the branch are as they were.
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('branch', '--show-current'), 'main');
  });

  it('never makes a release again', () => {
    assert.throws(() => starter(root), /template\/v0\.2\.0/);
  });

  it('refuses a link to a file only the template has', () => {
    put('docs/c.md', '[why](../PORTING.md)\n');
    assert.throws(
      () => release('0.3.0'),
      /PORTING\.md \(linked in docs\/c\.md\)/,
    );
  });

  it('drops marked blocks and rows, and refuses half a mark', () => {
    assert.equal(
      withoutTemplateOnly(
        '| a |\n| b <!-- template-only --> |\n\n# template-only begin\nc\n# template-only end\n\nd\n',
      ),
      '| a |\n\nd\n',
    );
    assert.throws(
      () => withoutTemplateOnly('# template-only begin\n', 'x.yml'),
      /x\.yml/,
    );
  });
});
