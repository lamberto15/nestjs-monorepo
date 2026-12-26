#!/usr/bin/env node
// `pnpm template:check`: in a copy of the template, what the project changed
// in the template's own files since the release it is on (docs/upgrading.md).
// The release is template.json's `version`, whose tag (`template/v<version>`,
// or `v<version>` in a project older than 0.24.0) a copy has from its
// `template` remote; a merge of a newer tag brings a newer template.json, so
// nothing else records it. Git already knows every
// difference: this only sorts them, by how an upgrade treats them. Given a
// later tag (`template:check template/v0.25.0`), it also lists the files merging it
// would conflict in (git merge-tree). It warns and exits 0: what the project
// changes is its own.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REPO } from './cli-paths.mjs';

/**
 * Files a project is expected to change, or that commands write again
 * (module:remove, feature:add, db:generate, client:generate): different,
 * and no sign of an edit to the template.
 */
const EXPECTED = [
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^README\.md$/,
  // The template's own policy and forms: a project writes its own.
  /^(SECURITY|CONTRIBUTING)\.md$/,
  /^\.github\/ISSUE_TEMPLATE\//,
  /^compose\.dev\.yaml$/,
  /^apps\/api\/src\/app\.module\.ts$/,
  // A removed module's tables, kept by module:remove.
  /^apps\/api\/src\/removed\//,
  /^apps\/api\/drizzle\//,
  /^apps\/api\/env\.example$/,
  /^apps\/api\/test\/fixtures\/generated-feature/,
  /^apps\/web\/src\/routeTree\.gen\.ts$/,
  /^packages\/api-client\/(src\/|openapi\.json$)/,
  // The names people see (docs/getting-started.md, "Renaming").
  /^apps\/web\/src\/locales\/en\/common\.json$/,
  /^apps\/web\/index\.html$/,
  /^apps\/web\/vite\.config\.ts$/,
  /^apps\/api\/src\/core\/http\/openapi\.ts$/,
];

/**
 * Shared files module:remove trims (tools/module.mjs, applyEdits): a file of
 * these that only lost lines lost a dropped module's. Any other one did so
 * when a line it lost is a `capability:` marker.
 */
const TRIMMED = [
  /^apps\/api\/src\/module-graph\.spec\.ts$/,
  /^knip\.jsonc$/,
  /^tools\/ci\/raw-sql\.allow\.json$/,
  /\.md$/,
];

const git = (root, ...args) => {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (run.status !== 0)
    throw new Error(run.stderr.trim() || `git ${args[0]} failed`);
  return run.stdout;
};
const lines = (text) => text.split('\n').filter(Boolean);

/**
 * The project's differences from the release's tag, sorted:
 * `changed` (template files with lines added or edited, or that lost lines
 * module:remove would not take: an upgrade may conflict there), `removed`
 * (template files deleted, or that only lost a dropped module's lines, as
 * module:remove leaves them: a conflict in one keeps the removal),
 * `expected` and `own` (files the template
 * does not have: an upgrade never conflicts on them, unless the template
 * adds one at the same path).
 */
export function check(root) {
  const { version } = JSON.parse(
    readFileSync(path.join(root, 'template.json'), 'utf8'),
  );
  const asks = (...args) => spawnSync('git', args, { cwd: root }).status === 0;
  const tags = [`template/v${version}`, `v${version}`];
  const known = tags.filter((it) =>
    asks('rev-parse', '--verify', '-q', `refs/tags/${it}`),
  );
  if (known.length === 0) return { tag: tags[0], missing: true };
  // A project may have fetched both: its own is the one it was merged from.
  const tag =
    known.find((it) => asks('merge-base', '--is-ancestor', it, 'HEAD')) ??
    known[0];
  const result = { tag, changed: [], removed: [], expected: [], own: [] };
  // Lines added per file (`-` for a binary one): none is a removal only.
  const added = new Map(
    lines(git(root, 'diff', '--numstat', '--no-renames', tag)).map((line) => {
      const [plus, , file] = line.split('\t');
      return [file, plus];
    }),
  );
  const entries = [
    // Tracked files against the tag, uncommitted changes included.
    ...lines(git(root, 'diff', '--name-status', '--no-renames', tag)).map(
      (line) => {
        const [status, file] = line.split('\t');
        return { status: status[0], file };
      },
    ),
    ...lines(git(root, 'ls-files', '--others', '--exclude-standard')).map(
      (file) => ({
        status: 'A',
        file,
      }),
    ),
  ];
  const trimmed = (file) =>
    TRIMMED.some((pattern) => pattern.test(file)) ||
    /^-.*capability:[\w-]+ (begin|end)\b/m.test(
      git(root, 'diff', tag, '--', file),
    );
  for (const { status, file } of entries) {
    if (EXPECTED.some((pattern) => pattern.test(file)))
      result.expected.push(file);
    else if (
      status === 'D' ||
      (status === 'M' && added.get(file) === '0' && trimmed(file))
    )
      result.removed.push(file);
    else if (status === 'A') result.own.push(file);
    else result.changed.push(file);
  }
  return result;
}

/**
 * The files a merge of `tag` into HEAD (commits only) would conflict in, as
 * `git merge` would see them: nothing is written to the work tree.
 */
export function conflicts(root, tag) {
  const run = spawnSync(
    'git',
    ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', tag],
    { cwd: root, encoding: 'utf8' },
  );
  // 0: a clean merge, 1: conflicts; anything else is git's own error.
  if (run.status !== 0 && run.status !== 1) {
    throw new Error(run.stderr.trim() || 'git merge-tree failed');
  }
  // The first line is the merged tree's id.
  return lines(run.stdout).slice(1);
}

function report(result) {
  if (result.missing) {
    console.log(
      `The tag ${result.tag} (template.json) is not here: git fetch template (docs/upgrading.md).`,
    );
    return;
  }
  console.log(`Compared with the template's ${result.tag} (template.json):\n`);
  if (result.changed.length > 0) {
    console.log(
      `Template files you changed: ${result.changed.length}. An upgrade may conflict in them; an extension point in the template would avoid the edit (docs/upgrading.md).`,
    );
    for (const file of result.changed.sort()) console.log(`  ${file}`);
  } else {
    console.log('Template files you changed: none.');
  }
  console.log(
    `\nRemoved: ${result.removed.length} (files deleted, or shared files that lost a dropped module's lines; on an upgrade, a conflict in one keeps the removal, docs/upgrading.md).`,
  );
  for (const file of result.removed.sort()) console.log(`  ${file}`);
  console.log(
    `Expected to differ (yours, or written by a command): ${result.expected.length}.`,
  );
  console.log(
    `Your own files (the template has none of them): ${result.own.length}.`,
  );
}

if (import.meta.main) {
  const { positionals } = parseArgs({ allowPositionals: true });
  const [command, next, ...rest] = positionals;
  if (command !== 'check' || rest.length > 0) {
    console.error('Usage: node tools/template.mjs check [<later tag>]');
    process.exit(2);
  }
  const remotes = lines(git(REPO, 'remote'));
  if (!remotes.includes('template')) {
    console.log(
      'No `template` remote: add it first (docs/upgrading.md, "A clone without the remote").',
    );
    process.exit(0);
  }
  report(check(REPO));
  if (next) {
    const files = conflicts(REPO, next);
    console.log(
      `\nMerging ${next} into HEAD (commits only) would conflict in: ${files.length ? files.length : 'none'}.`,
    );
    for (const file of files) console.log(`  ${file}`);
  }
}
