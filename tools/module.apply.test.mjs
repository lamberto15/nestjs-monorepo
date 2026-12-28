// `pnpm module:remove` on this repository's real modules, not a synthetic
// one (module.test.mjs): which modules code outside every module still
// holds, and a removal applied to a copy that must still type-check and
// write no migration. About a minute (list() reads every module; tsc), so it
// runs only with MODULE_APPLY_TEST=1:
//   MODULE_APPLY_TEST=1 node --test tools/module.apply.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { applyEdits, list, plan } from './module.mjs';

const REPO = path.resolve(import.meta.dirname, '..');

/**
 * Modules that code outside every module (src/cli, src/demo, main.ts, the
 * feature generator's templates) imports: no removal order frees them, so
 * removing one means editing that code. A new entry is a use the tool cannot
 * cut (as main.ts's of realtime was): give it an extension point instead.
 */
const HELD = [
  'iam/access',
  'iam/account',
  'iam/audit',
  'iam/auth',
  // What the operator CLI (src/cli) and every module's commands are built on.
  'iam/ops-cli',
  'iam/organization',
  'iam/tenants',
  'modules/fields',
  'modules/records',
];

/** The repository's files (tracked, and new ones not ignored) in a temp folder, its installed packages linked. */
function copy() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'module-apply-')));
  const listed = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: REPO, encoding: 'utf8' },
  );
  assert.equal(listed.status, 0, listed.stderr);
  for (const file of listed.stdout.split('\0').filter(Boolean)) {
    if (!existsSync(path.join(REPO, file))) continue;
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    // recursive: the skills in .claude are links to folders.
    cpSync(path.join(REPO, file), path.join(root, file), { recursive: true });
  }
  for (const dir of ['node_modules', 'apps/api/node_modules']) {
    symlinkSync(path.join(REPO, dir), path.join(root, dir), 'dir');
  }
  return root;
}

const run = (cwd, command, args) =>
  spawnSync(command, args, { cwd, encoding: 'utf8' });

describe(
  'module:remove on the real modules',
  {
    skip: !process.env.MODULE_APPLY_TEST && 'set MODULE_APPLY_TEST=1 to run',
  },
  () => {
    let root;
    after(() => root && rmSync(root, { recursive: true, force: true }));

    it('lists the modules only code outside every module holds', async () => {
      const rows = await list(REPO);
      const held = rows
        .filter(({ dependents }) =>
          dependents.some(
            (d) =>
              (d.kind === 'app' || d.kind === 'generator') &&
              !/^apps\/api\/src\/(iam|modules|features)\//.test(d.by),
          ),
        )
        .map(({ id }) => id);
      assert.deepEqual(held, HELD);
    });

    // Their part of a shared web file is marked `capability:<name>`; another
    // module may still go first (approvals before inbox, documents before branding).
    it('finds nothing of the web app to change by hand', async () => {
      const freed = [
        'branding',
        'client-errors',
        'config-bundles',
        'deliverability',
        'documents',
        'inbox',
        'messaging',
        'provider-credentials',
        'reports',
        'usage',
        'views',
      ];
      for (const name of freed) {
        const { dependents } = await plan(REPO, name);
        assert.deepEqual(
          dependents.filter((d) => d.kind.startsWith('web')),
          [],
          name,
        );
      }
    });

    // Their commands are their own, and no other module's tests reach into their folders.
    it('removes encryption-admin and tenant-move with nothing else to change', async () => {
      for (const name of ['encryption-admin', 'tenant-move']) {
        assert.deepEqual((await plan(REPO, name)).dependents, [], name);
      }
    });

    it('removes forms: tables kept, no migration, and the API still type-checks', async () => {
      root = copy();
      const p = await plan(root, 'forms');
      assert.deepEqual(p.dependents, []);
      applyEdits(root, p);
      assert.ok(
        existsSync(
          path.join(root, 'apps/api/src/removed/forms/forms.tables.ts'),
        ),
      );
      const migrations = () =>
        readdirSync(path.join(root, 'apps/api/drizzle')).sort();
      const before = migrations();
      const api = path.join(root, 'apps/api');
      const generated = run(api, 'node_modules/.bin/drizzle-kit', [
        'generate',
        '--name',
        'probe',
      ]);
      assert.equal(generated.status, 0, generated.stdout + generated.stderr);
      assert.deepEqual(migrations(), before, generated.stdout);
      const typecheck = run(api, 'node_modules/.bin/tsc', [
        '--noEmit',
        '-p',
        'tsconfig.json',
      ]);
      assert.equal(typecheck.status, 0, typecheck.stdout + typecheck.stderr);
      const graph = run(api, 'node_modules/.bin/vitest', [
        'run',
        'src/module-graph.spec.ts',
      ]);
      assert.equal(graph.status, 0, graph.stdout + graph.stderr);
    });
  },
);
