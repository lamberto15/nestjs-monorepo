#!/usr/bin/env node
// The clean copy `pnpm create nestjs-monorepo` gives (docs/upgrading.md, "For
// the template's maintainer"): the files of a commit without what only the
// template itself uses, as one commit on the branch `starter`, tagged
// `template/v<version>`. Its parent is the release before it, so a project
// merges a later release like any branch, and has none of the template's
// history. release.yml pushes both; starter.yml tries it on every push.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { REPO } from '../cli-paths.mjs';

/** What only the template uses: files, or folders with all they hold. */
const TEMPLATE_ONLY = [
  '.github/ISSUE_TEMPLATE',
  '.github/workflows/docs.yml',
  '.github/workflows/release.yml',
  '.github/workflows/starter.yml',
  'CONTRIBUTING.md',
  'PORTING.md',
  'SECURITY.md',
  'docs/releases',
  'packages/create-nestjs-monorepo',
  'tools/starter',
  'website',
];

/** The project's own README, in place of the template's. */
const README = 'tools/starter/project-readme.md';

/**
 * A file without its `template-only` parts: from a line with `template-only
 * begin` to the one with `template-only end`, and any line that ends with a
 * `<!-- template-only -->` of its own (a table's row).
 */
export function withoutTemplateOnly(text, file = '') {
  const kept = text
    .replace(
      /^[^\n]*\btemplate-only begin\b[^\n]*\n[\s\S]*?^[^\n]*\btemplate-only end\b[^\n]*\n/gm,
      '',
    )
    .replace(/^[^\n]*<!-- template-only -->[^\n]*\n/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+$/, '\n');
  if (/template-only (begin|end)\b/.test(kept))
    throw new Error(`${file}: a template-only mark without its other half.`);
  return kept;
}

/**
 * Writes the clean copy of `commit` in the repository `root` as a commit on
 * `starter`, tagged `template/v<version>`, and returns the tag. Only objects
 * and those two refs are written: no checkout, and the index stays as it is.
 */
export function starter(root, commit = 'HEAD') {
  const git = (args, options = {}) => {
    const run = spawnSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1 << 30,
      ...options,
      env: { ...process.env, ...options.env },
    });
    if (run.status !== 0)
      throw new Error(run.stderr.trim() || `git ${args[0]} failed`);
    return run.stdout;
  };
  const show = (file) => git(['cat-file', 'blob', `${commit}:${file}`]);
  const only = (file) =>
    TEMPLATE_ONLY.some((it) => file === it || file.startsWith(`${it}/`));

  let entries = git(['ls-tree', '-r', '-z', commit])
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const [, mode, id, file] = /^(\d+) \w+ (\w+)\t(.*)$/s.exec(line);
      return { mode, id, file };
    })
    .filter(({ file }) => !only(file));

  const write = (file, text) => {
    const id = git(['hash-object', '-w', '--stdin'], { input: text }).trim();
    entries.find((entry) => entry.file === file).id = id;
  };
  const marked = git(['grep', '-lz', 'template-only', commit])
    .split('\0')
    .filter(Boolean)
    .map((found) => found.slice(commit.length + 1))
    .filter((file) => !only(file));
  for (const file of marked) write(file, withoutTemplateOnly(show(file), file));
  write('README.md', show(README));
  write(
    'pnpm-lock.yaml',
    show('pnpm-lock.yaml').replace(
      /^ {2}packages\/create-nestjs-monorepo: \{\}\n\n/m,
      '',
    ),
  );
  // Where each page's links lead: a picture no page shows stays out, and a
  // link to a file that is not in the copy is an error.
  const links = entries
    .filter(({ file, mode }) => file.endsWith('.md') && mode !== '120000')
    .flatMap(({ file, id }) =>
      [
        ...git(['cat-file', 'blob', id])
          .replace(/^( *)```[\s\S]*?^\1```|`[^`\n]*`/gm, '')
          .matchAll(/\]\((?![a-z]+:|\/|#)([^)\s#]+)/gi),
      ].map(([, to]) => ({
        file,
        to: path.posix.join(path.posix.dirname(file), to).replace(/\/$/, ''),
      })),
    );
  const shown = new Set(links.map(({ to }) => to));
  entries = entries.filter(
    ({ file }) => !file.startsWith('docs/images/') || shown.has(file),
  );
  const broken = links.filter(
    ({ to }) =>
      !entries.some(({ file }) => file === to || file.startsWith(`${to}/`)),
  );
  if (broken.length > 0)
    throw new Error(
      `Only the template has these: ${broken.map((it) => `${it.to} (linked in ${it.file})`).join(', ')}`,
    );

  const index = {
    env: {
      GIT_INDEX_FILE: path.join(
        git(['rev-parse', '--absolute-git-dir']).trim(),
        `starter-index-${process.pid}`,
      ),
    },
  };
  git(['read-tree', '--empty'], index);
  git(['update-index', '-z', '--index-info'], {
    ...index,
    input: entries.map((e) => `${e.mode} ${e.id}\t${e.file}\0`).join(''),
  });
  const tree = git(['write-tree'], index).trim();
  rmSync(index.env.GIT_INDEX_FILE);

  const { version } = JSON.parse(show('template.json'));
  const tag = `template/v${version}`;
  const parent = git([
    'for-each-ref',
    '--format=%(objectname)',
    'refs/heads/starter',
  ]).trim();
  const date = git(['log', '-1', '--format=%cI', commit]).trim();
  const bot = 'github-actions[bot]';
  const email = '41898282+github-actions[bot]@users.noreply.github.com';
  const id = git(
    [
      'commit-tree',
      tree,
      ...(parent ? ['-p', parent] : []),
      '-m',
      `chore: nestjs-monorepo ${version}`,
      '-m',
      `https://github.com/lamberto15/nestjs-monorepo/releases/tag/v${version}`,
    ],
    {
      env: {
        GIT_AUTHOR_NAME: bot,
        GIT_AUTHOR_EMAIL: email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: bot,
        GIT_COMMITTER_EMAIL: email,
        GIT_COMMITTER_DATE: date,
      },
    },
  ).trim();
  // Refuses a tag that is there: a release's copy never changes.
  git(['update-ref', `refs/tags/${tag}`, id, '']);
  git(['update-ref', 'refs/heads/starter', id]);
  return tag;
}

if (import.meta.main) {
  try {
    console.log(starter(REPO, process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
