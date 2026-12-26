import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { create, newestVersion, projectName } from './index.mjs';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
};
const env = {
  ...process.env,
  ...IDENTITY,
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const git = (cwd, ...args) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};

describe('create-nestjs-monorepo', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'create-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  // A template with three releases, one a pre-release, and work after the last.
  const template = path.join(root, 'template');
  git(root, 'init', '-q', '-b', 'main', template);
  const put = (file, text) => writeFileSync(path.join(template, file), text);
  put(
    'package.json',
    '{\n  "name": "nestjs-monorepo",\n  "private": true\n}\n',
  );
  put('compose.dev.yaml', 'name: nestjs-monorepo-dev\nservices: {}\n');
  put('README.md', '# nestjs-monorepo\n\nA template.\n');
  for (const version of ['0.1.0', '0.10.0', '0.11.0-rc.1']) {
    const tag = `template/v${version}`;
    put('template.json', `{ "version": "${version}" }\n`);
    git(template, 'add', '.');
    git(template, 'commit', '-q', '-m', tag);
    git(template, 'tag', tag);
  }
  // The template's own history and tags, which no project gets.
  put('unreleased.txt', 'not in a release\n');
  git(template, 'add', '.');
  git(template, 'commit', '-q', '-m', 'unreleased');
  git(template, 'tag', 'v0.12.0');

  it('takes the newest release, numerically, without pre-releases', () => {
    assert.equal(newestVersion(template), '0.10.0');
  });

  it('names the project after its folder', () => {
    assert.equal(projectName('/work/My App'), 'my-app');
    assert.equal(projectName('acme_api'), 'acme-api');
  });

  it('clones the release, renamed and committed, without the template’s own history', () => {
    // create() commits with the user's git identity: the test's, here.
    Object.assign(process.env, env);
    const dir = path.join(root, 'acme');
    assert.deepEqual(create(dir, { from: template }), {
      name: 'acme',
      release: '0.10.0',
    });
    const read = (file) => readFileSync(path.join(dir, file), 'utf8');
    assert.match(read('package.json'), /"name": "acme"/);
    assert.match(read('compose.dev.yaml'), /^name: acme-dev$/m);
    assert.match(read('README.md'), /^# acme$/m);
    assert.match(read('template.json'), /"0\.10\.0"/);
    assert.equal(git(dir, 'branch', '--show-current'), 'main');
    assert.equal(git(dir, 'remote'), 'template');
    // The release is there to merge against; one commit of its own on top.
    assert.equal(
      git(dir, 'rev-list', '--count', 'template/v0.10.0..HEAD'),
      '1',
    );
    assert.deepEqual(git(dir, 'tag').split('\n'), [
      'template/v0.1.0',
      'template/v0.10.0',
      'template/v0.11.0-rc.1',
    ]);
    // A later fetch brings a new release's tag, and still nothing else.
    git(template, 'tag', 'template/v0.13.0', 'template/v0.10.0');
    git(dir, 'fetch', '-q', 'template');
    assert.match(git(dir, 'tag'), /template\/v0\.13\.0/);
    assert.doesNotMatch(git(dir, 'tag'), /^v/m);
    git(template, 'tag', '-d', 'template/v0.13.0');
    assert.throws(
      () =>
        create(path.join(root, 'old'), { from: template, version: '0.9.0' }),
      /no 0\.9\.0 to start from/,
    );
    assert.equal(git(dir, 'status', '--porcelain'), '');
  });

  it('leaves no folder behind when it cannot commit, so a second run works', () => {
    const saved = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (/^GIT_(AUTHOR|COMMITTER)_/.test(key)) delete process.env[key];
    }
    // No identity anywhere, and none guessed from the host.
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.useConfigOnly',
      GIT_CONFIG_VALUE_0: 'true',
    });
    const dir = path.join(root, 'no-identity');
    try {
      assert.throws(() => create(dir, { from: template }), /git commit/);
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, saved);
    }
    assert.equal(existsSync(dir), false);
    assert.equal(create(dir, { from: template }).name, 'no-identity');
  });

  it('names its command so npm keeps it', () => {
    // npm 11 drops a bin whose path starts with `./` when publishing, and
    // `pnpm create nestjs-monorepo` would then have nothing to run.
    const manifest = JSON.parse(
      readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
    );
    assert.deepEqual(manifest.bin, { 'create-nestjs-monorepo': 'index.mjs' });
  });

  it('refuses a folder that is not empty', () => {
    assert.throws(
      () => create(path.join(root, 'acme'), { from: template }),
      /not empty/,
    );
  });
});
