#!/usr/bin/env node
// `pnpm module:list` and `pnpm module:remove <name> [--apply] [--drop-tables]`:
// what an adopter may drop, and dropping it (docs/removing-a-module.md). A
// module is its folder and its line in app.module.ts (AGENTS.md, rules 2 and
// 3), so removing one is deleting both, its web pages, then running the
// commands that regenerate what was derived from it: env.example, the typed
// client and the route tree. A shipped module's tables stay (its tables files
// move to apps/api/src/removed), so the template's later migrations still
// apply; --drop-tables drops them. Without --apply it only says what it would
// do. It refuses while anything else uses the module: who depends on whom
// comes from the same graph the dependency rule is checked on
// (apps/api/test/module-graph.ts).
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inside, REPO } from './cli-paths.mjs';
import { regenerateRouteTree } from './route-tree.mjs';

const API = 'apps/api';
const SRC = `${API}/src`;
const WEB = 'apps/web/src';
/** Where a removed module's tables files are kept (keptFiles()). */
const REMOVED = `${SRC}/removed`;

const graphUrl = (root) =>
  pathToFileURL(path.join(root, API, 'test/module-graph.ts')).href;

/** The shared graph (apps/api/test/module-graph.ts), loaded with Node's type stripping. */
async function loadGraph(root) {
  return import(graphUrl(root));
}

/** The feature generator's add-ons (apps/api/schematics/feature/addons.js), by the paths they import. */
async function loadAddons(root) {
  const file = path.join(root, API, 'schematics/feature/addons.js');
  return existsSync(file) ? import(pathToFileURL(file).href) : { ADDONS: {} };
}

/**
 * The fixture the generator's drift test compares with its output
 * (apps/api/test/fixtures/generated-feature.spec.ts), and the options it is
 * generated with: written again, with the add-ons left, after a removal.
 */
const GENERATED = `${API}/test/fixtures/generated-feature`;
const GENERATED_OPTIONS = `${API}/test/fixtures/generated-feature.options.json`;

/** A module's own test fixtures: `apps/api/test/fixtures/<name>`, removed with it. */
const fixtureOf = (target) => `${API}/test/fixtures/${target.name}`;

/** The TypeScript compiler, the API's dependency: app.module.ts is read as code, not text. */
async function loadTypeScript(root) {
  const api = createRequire(path.join(root, API, 'package.json'));
  return (await import(pathToFileURL(api.resolve('typescript')).href)).default;
}

const rel = (root, file) => path.relative(root, file).split(path.sep).join('/');

function files(root, pattern, cwd = '.') {
  return globSync(pattern, {
    cwd: path.join(root, cwd),
    exclude: (name) => name === 'node_modules' || name === 'dist',
  }).map((file) => path.join(cwd, file).split(path.sep).join('/'));
}

const read = (root, file) => readFileSync(path.join(root, file), 'utf8');

/**
 * `favorites`, `modules/favorites` or `features/invoices` to the module's
 * id and folder. A bare name must be one level's only; `core` is always
 * there (apps/api/AGENTS.md) and is never removed.
 */
export function resolveName(root, name, LEVELS) {
  const given = String(name ?? '')
    .replace(/^(\.\/)?(apps\/api\/)?src\//, '')
    .replace(/\/$/, '');
  const parts = given.split('/');
  if (
    parts.length > 2 ||
    !parts.every((part) => /^[a-z0-9][a-z0-9-]*$/.test(part))
  ) {
    throw new Error(
      `"${name}": a module is named by its folder: favorites, modules/favorites, features/invoices.`,
    );
  }
  const exists = (level, folder) => {
    const dir = path.join(root, SRC, level, folder);
    return existsSync(dir) && statSync(dir).isDirectory();
  };
  let found;
  if (parts.length === 2) {
    if (!LEVELS.includes(parts[0])) {
      throw new Error(`"${name}": the levels are ${LEVELS.join(', ')}.`);
    }
    found = exists(parts[0], parts[1]) ? [given] : [];
  } else {
    found = LEVELS.filter((level) => exists(level, given)).map(
      (level) => `${level}/${given}`,
    );
  }
  if (found.length === 0) throw new Error(`No module "${name}" in ${SRC}.`);
  if (found.length > 1) {
    throw new Error(
      `"${name}" is ambiguous: ${found.join(', ')}. Name it with its level.`,
    );
  }
  const [id] = found;
  if (id.startsWith('core/')) {
    throw new Error(
      `${id} is core: always there, never removed (apps/api/AGENTS.md, "Folders").`,
    );
  }
  return { id, name: id.split('/')[1], dir: `${SRC}/${id}` };
}

/** The modules an adopter may consider: every one above core. */
export function modulesIn(root, LEVELS) {
  return LEVELS.filter((level) => level !== 'core').flatMap((level) => {
    const dir = path.join(root, SRC, level);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => statSync(path.join(dir, name)).isDirectory())
      .sort()
      .map((name) => `${level}/${name}`);
  });
}

const under = (file, dir) => file === dir || file.startsWith(`${dir}/`);

/**
 * Everything outside the module's folder that uses it, in the API: modules
 * (the dependency graph, tests left out, as the rule reads it), the
 * entry points and commands (src/cli, src/demo, main.ts…), tests, and the
 * feature generator, which names its add-ons by path. The kept tables of a
 * module removed before (src/removed) only when its tables are dropped:
 * otherwise what they import of it is kept too (keptFiles()).
 */
export function apiDependents(
  root,
  target,
  graph,
  addons,
  edges = graph.moduleGraph(path.join(root, SRC)),
  keep = true,
) {
  const src = path.join(root, SRC);
  const found = [];
  for (const [from, targets] of edges) {
    if (targets.has(target.id)) found.push({ kind: 'module', by: from });
  }
  const owned = [path.join(src, target.id), path.join(root, fixtureOf(target))];
  const scanned = [
    ...graph.sources(src),
    ...graph.sources(path.join(root, API, 'test')),
  ];
  for (const file of scanned) {
    const name = rel(root, file);
    if (
      under(name, target.dir) ||
      under(name, fixtureOf(target)) ||
      // Generator output, written again after the removal (regenerated()).
      under(name, GENERATED) ||
      name === `${SRC}/app.module.ts` ||
      (keep && under(name, REMOVED))
    ) {
      continue;
    }
    const module = graph.moduleOf(src, file);
    const isTest = graph.isTest(file) || under(name, `${API}/test`);
    // A module's own code is in the graph above.
    if (module && !isTest) continue;
    if (
      graph.importsOf(file).some((to) => owned.some((dir) => under(to, dir)))
    ) {
      found.push({
        kind: under(name, REMOVED) ? 'kept' : isTest ? 'test' : 'app',
        by: name,
      });
    }
  }
  // The generator's templates name what a feature imports by path
  // ('modules/records/…'); so may another add-on's file, and its imports
  // and what its e2e spec boots are paths too.
  const named = new RegExp(`['"]${target.id}/`);
  const others = files(root, 'modules/*/*.addon.js', SRC).filter(
    (file) => !under(file, target.dir),
  );
  for (const file of [
    ...files(root, '**/*.js', `${API}/schematics`),
    ...others,
  ]) {
    if (named.test(read(root, file))) {
      found.push({ kind: 'generator', by: file });
    }
  }
  for (const [addon, spec] of Object.entries(addons.ADDONS)) {
    const file = `${SRC}/modules/${addon}/${addon}.addon.js`;
    if (
      `modules/${addon}` === target.id ||
      !existsSync(path.join(root, file))
    ) {
      continue;
    }
    const paths = [spec.imports, spec.boot, spec.columns].flatMap((map) =>
      Object.values(map ?? {}),
    );
    if (paths.some((to) => typeof to === 'string' && under(to, target.id))) {
      found.push({
        kind: 'generator',
        by: file,
        why: `the add-on "${addon}"`,
      });
    }
  }
  // One line per place: a file may name it twice.
  return [...new Map(found.map((d) => [`${d.kind} ${d.by}`, d])).values()];
}

/** The operations of the module's controllers, from the client's OpenAPI document (operationId is `Class_method_v1`). */
export function routesOf(root, target) {
  const doc = path.join(root, 'packages/api-client/openapi.json');
  if (!existsSync(doc)) return [];
  const classes = new Set(
    files(root, '**/*.ts', target.dir)
      .filter((file) => !/\.(spec|e2e-spec)\.ts$/.test(file))
      .flatMap((file) =>
        [...read(root, file).matchAll(/\bclass\s+(\w+)/g)].map(([, n]) => n),
      ),
  );
  let paths;
  try {
    ({ paths } = JSON.parse(readFileSync(doc, 'utf8')));
  } catch {
    // Mid-merge it may hold conflict markers (docs/upgrading.md): the web
    // part is then found by the module's name only.
    console.warn(
      `${doc} does not parse (a merge conflict?): its routes are not read. Run pnpm client:generate, then this again, to have them.`,
    );
    return [];
  }
  const routes = [];
  for (const [route, operations] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      const owner = operation?.operationId?.split('_')[0];
      if (owner && classes.has(owner)) {
        routes.push({ method: method.toUpperCase(), path: route });
      }
    }
  }
  return routes;
}

/** `/v1/tags/{id}`, `/v1/tags/:id` and `/v1/tags/${id}` read as one path. */
const normalPath = (route) =>
  route
    .replace(/\$\{[^}]*\}/g, '{}')
    .replace(/\{[^}]*\}/g, '{}')
    .replace(/:[A-Za-z_]\w*/g, '{}')
    .replace(/\/$/, '');

/** The API paths a web file names: the typed client's, msw's and fetch's, not a comment's example. */
const pathsIn = (text) =>
  [
    ...text
      .replace(/^\s*(\*|\/\/).*$/gm, '')
      .matchAll(/['"`](\/v\d+\/[^'"`\s?]*)/g),
  ].map(([, p]) => normalPath(p));

/**
 * The blocks of `text` marked for the module, a line each way:
 * `// capability:<name> begin` … `// capability:<name> end` (or the
 * `{/* … *\/}` of JSX). Code a module adds to a shared web file is marked so;
 * removing the module removes the blocks. `text` without them, how many,
 * and a problem when the markers don't pair.
 */
export function unmark(text, name) {
  const marker = new RegExp(
    `^\\s*(?://|\\{/\\*)\\s*capability:${name} (begin|end)\\b`,
  );
  const kept = [];
  let open = false;
  let blocks = 0;
  let problem;
  for (const line of text.split('\n')) {
    const found = line.match(marker);
    if (found?.[1] === 'begin') {
      if (open) problem ??= 'a begin inside a block';
      open = true;
      blocks += 1;
    } else if (found?.[1] === 'end') {
      if (!open) problem ??= 'an end without its begin';
      open = false;
    } else if (!open) {
      kept.push(line);
    }
  }
  if (open) problem ??= 'a begin without its end';
  return { text: kept.join('\n'), blocks, problem };
}

/** The names `text` exports by declaration (`export function x`, `export const x`…). */
const exportedNames = (text) =>
  [
    ...text.matchAll(
      /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+(\w+)/gm,
    ),
  ].map(([, n]) => n);

/** `import { a, b as c, type d } from 'x'`: each import's names and specifier. */
const namedImports = (text) =>
  [
    ...text.matchAll(
      /import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g,
    ),
  ].map(([, names, spec]) => ({
    spec,
    names: names
      .split(',')
      .map(
        (n) =>
          n
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/)[0],
      )
      .filter(Boolean),
  }));

/**
 * The module's part of the web app, by its conventions: a feature folder
 * `apps/web/src/features/<f>` named after the module or its route
 * (`naming-series` for `/v1/naming-series`), with its nav entry, tests and
 * texts (`locales/<lng>/<f>.json`); its pages under `routes/`: those in
 * `routes/_app/<f>/`, and those built from its folders alone; the browser
 * test `apps/web-e2e/test/<f>.spec.ts`; and the blocks marked
 * `capability:<name>` in shared files. Whatever else
 * uses those files, the module's routes or its texts is a blocker: it has
 * to change first.
 */
export function webPart(root, target, routes, LEVELS) {
  const web = path.join(root, WEB);
  const none = { remove: [], marked: [], blockers: [] };
  if (!existsSync(web)) return none;
  const paths = new Set(routes.map((r) => normalPath(r.path)));
  // A route's first segment names the module's web feature unless it is
  // another module's name (messaging's `/v1/webhooks/…` is not the
  // webhooks feature).
  const modules = modulesIn(root, LEVELS).map((id) => id.split('/')[1]);
  const names = new Set([
    target.name,
    ...routes
      .map((r) => r.path.split('/')[2])
      .filter((segment) => segment && !modules.includes(segment)),
  ]);
  const folders = [...names].filter((n) =>
    existsSync(path.join(web, 'features', n)),
  );
  const all = files(root, '**/*.{ts,tsx,mts,js}', 'apps/web').filter(
    (file) =>
      !file.endsWith('routeTree.gen.ts') && !under(file, 'apps/web/public'),
  );
  const featureImports = (text) =>
    [...text.matchAll(/['"]@\/features\/([^/'"]+)/g)].map(([, f]) => f);
  const remove = new Set(
    all.filter((file) =>
      folders.some((f) => under(file, `${WEB}/features/${f}`)),
    ),
  );
  // A route file is the module's when it imports the module's feature and is
  // in that feature's folder (`routes/_app/<f>/`) or takes from any other
  // only the permission gate every page's route takes (`requirePermission`,
  // features/access/gate).
  for (const file of all.filter((f) => under(f, `${WEB}/routes`))) {
    const text = unmark(read(root, file), target.name).text;
    const imports = [
      ...text.matchAll(
        /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@\/features\/([^/'"]+)/g,
      ),
    ].map(([, names, feature]) => ({
      feature,
      names: names
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean),
    }));
    if (
      featureImports(text).some((f) => folders.includes(f)) &&
      (folders.some((f) => under(file, `${WEB}/routes/_app/${f}`)) ||
        imports.every(
          (i) =>
            folders.includes(i.feature) ||
            i.names.every((n) => n === 'requirePermission'),
        ))
    ) {
      remove.add(file);
    }
  }
  const locales = folders.flatMap((f) =>
    files(root, `*/${f}.json`, `${WEB}/locales`),
  );
  // The browser tests (Playwright, apps/web-e2e/test): `<f>.spec.ts` is
  // the web feature's own.
  const browser = files(root, '**/*.ts', 'apps/web-e2e').filter(
    (file) => !/playwright-report|test-results/.test(file),
  );
  const ownTests = browser.filter(
    (file) =>
      under(file, 'apps/web-e2e/test') &&
      folders.includes(path.basename(file, '.spec.ts')),
  );
  const marked = [];
  const blockers = [];
  const shared = [];
  for (const file of [...all, ...browser]) {
    if (remove.has(file) || ownTests.includes(file)) continue;
    const original = read(root, file);
    const { text, blocks, problem } = unmark(original, target.name);
    if (problem) {
      blockers.push({
        kind: 'web',
        by: file,
        why: `capability:${target.name} markers: ${problem}`,
      });
    } else if (blocks && text.trim() === '') {
      // Every line of it is the module's: the file goes.
      remove.add(file);
    } else {
      if (blocks) marked.push({ file, blocks, text, original });
      shared.push({ file, text });
    }
  }
  // What a marked block exports is gone with it: a file still importing it
  // would not build.
  const gone = marked.map(({ file, text, original }) => ({
    file,
    names: exportedNames(original).filter(
      (n) => !exportedNames(text).includes(n),
    ),
  }));
  for (const { file, text } of shared) {
    const why = [];
    for (const { names, spec } of namedImports(text)) {
      const to = spec.startsWith('@/')
        ? `${WEB}/${spec.slice(2)}`
        : spec.startsWith('.')
          ? rel(root, path.resolve(root, path.dirname(file), spec))
          : undefined;
      const from = gone.find(
        (g) =>
          to &&
          g.file !== file &&
          (g.file.startsWith(`${to}.`) || g.file.startsWith(`${to}/index.`)),
      );
      const lost = from && names.filter((n) => from.names.includes(n));
      if (lost?.length) {
        why.push(
          `imports ${lost.join(', ')}, which a capability:${target.name} block of ${from.file} removes`,
        );
      }
    }
    const imported = featureImports(text).filter((f) => folders.includes(f));
    if (imported.length) why.push(`imports features/${imported[0]}`);
    const named = pathsIn(text).find((p) => paths.has(p));
    if (named) why.push(`calls ${named}`);
    const relative = [...text.matchAll(/from '((?:\.\.?|@)\/[^']+)'/g)]
      .map(([, spec]) =>
        spec.startsWith('@/')
          ? `${WEB}/${spec.slice(2)}`
          : rel(root, path.resolve(root, path.dirname(file), spec)),
      )
      .find((to) =>
        [...remove].some(
          (r) => r === to || r.startsWith(`${to}.`) || r.startsWith(`${to}/`),
        ),
      );
    if (relative && !imported.length) why.push(`imports ${relative}`);
    const texts = folders.find((f) =>
      new RegExp(`['"\`]${f}:|useTranslation\\(\\s*\\[?['"]${f}['"]`).test(
        text,
      ),
    );
    if (texts) why.push(`uses the ${texts} texts`);
    if (why.length) {
      blockers.push({
        kind: under(file, 'apps/web-e2e') ? 'web-e2e' : 'web',
        by: file,
        why: why.join(', '),
      });
    }
  }
  return {
    remove: [...remove, ...locales, ...ownTests].sort(),
    marked,
    blockers,
  };
}

/**
 * What stays of the module when its tables are kept: its `*.tables.ts`, the
 * files of its folder they import (the types of their JSON columns), and
 * those that kept tables of a module removed before import from it; each
 * with where it goes, `apps/api/src/removed/<name>/<same path>`. The depth
 * is the same, so a kept file's imports, and a later release's change to
 * it, still apply (git follows the move).
 */
export function keptFiles(root, target, graph) {
  const own = (file) => under(rel(root, file), target.dir) && existsSync(file);
  const ts = (file) => file.replace(/\.js$/, '.ts');
  const removed = path.join(root, REMOVED);
  const kept = new Set();
  const visit = (file) => {
    if (kept.has(file) || !own(file)) return;
    kept.add(file);
    for (const to of graph.importsOf(file)) visit(ts(to));
  };
  for (const file of files(root, '**/*.tables.ts', target.dir)) {
    visit(path.join(root, file));
  }
  for (const file of existsSync(removed) ? graph.sources(removed) : []) {
    for (const to of graph.importsOf(file)) visit(ts(to));
  }
  return [...kept].sort().map((file) => {
    const from = rel(root, file);
    return {
      from,
      to: `${REMOVED}/${target.name}/${path.relative(target.dir, from)}`,
    };
  });
}

/**
 * `text`'s relative imports, for a file that moves from `from` to `to`
 * (absolute paths) while `moved` (absolute `.ts` paths, old to new) move
 * too. Imports that still resolve are left as they are.
 */
export function repoint(text, from, to, moved) {
  return text.replace(
    /((?:from|import)\s*\(?\s*')(\.\.?\/[^']+)'/g,
    (_, head, spec) => {
      const old = path.resolve(path.dirname(from), spec);
      const dest =
        moved.get(old.replace(/\.js$/, '.ts'))?.replace(/\.ts$/, '.js') ?? old;
      const next = path
        .relative(path.dirname(to), dest)
        .split(path.sep)
        .join('/');
      return `${head}${next.startsWith('.') ? next : `./${next}`}'`;
    },
  );
}

/**
 * The tables, enums, views and sequences its `*.tables.ts` declare: kept, or
 * what the drop migration drops. A record's table (`recordTable(INVOICE)`) is
 * named by its declaration (`<item>.record.ts`). A name this can't read is
 * still listed, by its constant or its file: its data goes as well.
 */
export function tablesOf(root, target) {
  const code = files(root, '**/*.ts', target.dir)
    .map((file) => read(root, file))
    .join('\n');
  const recordTable = (record) =>
    code.match(
      new RegExp(
        `\\b${record}\\s*=\\s*defineRecord\\([^]*?\\btable:\\s*['"]([\\w-]+)['"]`,
      ),
    )?.[1];
  return files(root, '**/*.tables.ts', target.dir).map((file) => {
    const names = [
      ...read(root, file).matchAll(
        /^export const (\w+)\s*=\s*([\w.]+)\(\s*(?:['"]([\w-]+)['"]|(\w+))?/gm,
      ),
    ]
      .filter(([, , maker]) =>
        /(table|enum|schema|view|sequence|rls)$/i.test(maker),
      )
      .map(
        ([, constant, , name, record]) =>
          name ?? recordTable(record) ?? constant,
      );
    return {
      file,
      names: names.length ? names : [`every table of ${path.basename(file)}`],
    };
  });
}

/**
 * Its environment variables, as env.example lists them (generated from the
 * `schema` of every *.config.ts, tools/env-example.mjs): under the module's
 * own headings. One another config also declares stays.
 */
export function envOf(root, target) {
  const example = path.join(root, API, 'env.example');
  if (!existsSync(example)) return [];
  const variables = [];
  let mine = false;
  for (const line of readFileSync(example, 'utf8').split('\n')) {
    const heading = line.match(/^# --- (.+) ---$/);
    if (heading) mine = under(heading[1], target.id);
    const variable = line.match(/^#? ?([A-Z][A-Z0-9_]*)=/);
    if (mine && variable) variables.push(variable[1]);
  }
  const others = files(root, '**/*.config.ts', SRC).filter(
    (file) => !under(file, target.dir),
  );
  return variables.map((name) => ({
    name,
    alsoIn: others.filter((file) =>
      new RegExp(`\\b${name}\\s*:`).test(read(root, file)),
    ),
  }));
}

/**
 * The module's imports and entries in app.module.ts, as the compiler reads
 * them, and the file without them. Anything else naming them there is a
 * problem: the tool edits only the import lines and the `imports: [...]`
 * entries (with the comment above one, when it heads that entry alone).
 */
export function appModuleEdit(ts, text, target) {
  const file = ts.createSourceFile(
    'app.module.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const prefix = `./${target.id}/`;
  const declarations = file.statements.filter(
    (s) =>
      ts.isImportDeclaration(s) && s.moduleSpecifier.text.startsWith(prefix),
  );
  const names = new Set(
    declarations.flatMap((d) => {
      const bindings = d.importClause?.namedBindings;
      return [
        ...(d.importClause?.name ? [d.importClause.name.text] : []),
        ...(bindings && ts.isNamedImports(bindings)
          ? bindings.elements.map((e) => e.name.text)
          : []),
      ];
    }),
  );
  const elements = [];
  const problems = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && names.has(node.text)) {
      // The entry itself: `XModule` or `XModule.forRoot(...)`.
      let entry = node;
      while (
        entry.parent &&
        (ts.isPropertyAccessExpression(entry.parent) ||
          ts.isCallExpression(entry.parent)) &&
        !ts.isArrayLiteralExpression(entry.parent)
      ) {
        entry = entry.parent;
      }
      const list = entry.parent;
      const property = list?.parent;
      if (
        list &&
        ts.isArrayLiteralExpression(list) &&
        property &&
        ts.isPropertyAssignment(property) &&
        property.name.getText(file) === 'imports'
      ) {
        if (!elements.includes(entry)) elements.push(entry);
      } else {
        const { line } = file.getLineAndCharacterOfPosition(
          node.getStart(file),
        );
        problems.push(
          `line ${line + 1}: ${node.text} used outside the imports list`,
        );
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);

  const lineStart = (pos) => text.lastIndexOf('\n', pos - 1) + 1;
  const lineEnd = (pos) => {
    const end = text.indexOf('\n', pos);
    return end < 0 ? text.length : end + 1;
  };
  const ranges = declarations.map((d) => [
    lineStart(d.getStart(file)),
    lineEnd(d.getEnd()),
  ]);
  const comments = [];
  const removedComments = [];
  for (const element of elements) {
    const start = element.getStart(file);
    let end = element.getEnd();
    if (text[end] === ',') end += 1;
    if (
      text.slice(lineStart(start), start).trim() !== '' ||
      text.slice(end, lineEnd(end)).trim() !== ''
    ) {
      problems.push(
        `${element.getText(file)} shares its line with another entry`,
      );
      continue;
    }
    // A comment above the entry heads the entries after it up to the next
    // comment: when it heads this one alone it goes with it; when others
    // follow, whether it was about this one only a reader can tell.
    const leading = (node) =>
      ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
    const own = leading(element);
    const siblings = element.parent.elements;
    const after = siblings[siblings.indexOf(element) + 1];
    const alone =
      !after || leading(after).length > 0 || elements.includes(after);
    if (own.length && alone) {
      ranges.push([lineStart(own[0].pos), lineEnd(end)]);
      removedComments.push(...own.map((r) => text.slice(r.pos, r.end)));
    } else {
      ranges.push([lineStart(start), lineEnd(end)]);
      comments.push(...own.map((r) => text.slice(r.pos, r.end)));
    }
  }
  let next = text;
  for (const [from, to] of ranges.sort((a, b) => b[0] - a[0])) {
    next = next.slice(0, from) + next.slice(to);
  }
  return {
    imports: declarations.map((d) => d.getText(file)),
    entries: elements.map((e) => e.getText(file)),
    comments,
    removedComments,
    problems,
    text: next,
  };
}

/** Markdown links into the module's folder, and the PORTING.md lines naming it. */
export function docsOf(root, target) {
  const links = [];
  const mdFiles = files(root, '**/*.md').filter(
    (file) =>
      !under(file, target.dir) &&
      !file.includes('node_modules') &&
      !under(file, 'website/generated') && // written again by the site's build
      !under(file, 'docs/releases'), // history
  );
  const moduleRef = new RegExp(`(?:^|[^\\w/-])${target.id}(?:$|[^\\w-])`);
  for (const file of mdFiles) {
    read(root, file)
      .split('\n')
      .forEach((line, at, lines) => {
        const into = [...line.matchAll(/\]\(([^)\s#]+)/g)].some(([, href]) => {
          if (/^[a-z]+:/i.test(href)) return false;
          const to = rel(root, path.resolve(root, path.dirname(file), href));
          return under(to, target.dir);
        });
        const mentioned = !into && moduleRef.test(line);
        if (!into && !mentioned) return;
        // A list's entry for it, the link alone or `[name](link): what it is`
        // on one line, goes with it (docs/modules.md); a sentence that links
        // to or mentions it is the adopter's to rewrite.
        const alone =
          into &&
          /^\s*[-*]\s*\[[^\]]*\]\([^)]*\)([.;,]?\s*$|: )/.test(line) &&
          !/^\s+[^\s*-]/.test(lines[at + 1] ?? '');
        links.push({ file, line: at + 1, text: line.trim(), alone });
      });
  }
  const porting = existsSync(path.join(root, 'PORTING.md'))
    ? read(root, 'PORTING.md')
        .split('\n')
        .map((text, at) => ({ line: at + 1, text: text.trim() }))
        .filter(({ text }) =>
          new RegExp(`(^|[^\\w-])${target.name}([^\\w-]|$)`).test(text),
        )
    : [];
  return { links, porting };
}

/** Its files' entries in the raw SQL allowlist (tools/ci/raw-sql.mjs fails on one whose file is gone). */
export function rawSqlEntries(root, target) {
  const file = path.join(root, 'tools/ci/raw-sql.allow.json');
  if (!existsSync(file)) return [];
  return Object.keys(JSON.parse(readFileSync(file, 'utf8'))).filter((f) =>
    under(f, target.dir),
  );
}

/**
 * The modules that use it, directly or through another, each before what it
 * uses: an order they can be removed in, the refusal's hint.
 */
export function removalOrder(edges, id) {
  const order = [];
  const seen = new Set();
  const visit = (module) => {
    for (const [from, targets] of edges) {
      if (targets.has(module) && !seen.has(from)) {
        seen.add(from);
        visit(from);
        order.push(from);
      }
    }
  };
  visit(id);
  return order;
}

/**
 * The lines of `text` the ranges are on, removed: each range with the comma
 * after it, to the end of its line. A range sharing its line with other code
 * stays, returned for the caller to report.
 */
function dropLines(text, ranges) {
  const lineStart = (pos) => text.lastIndexOf('\n', pos - 1) + 1;
  const lineEnd = (pos) => {
    const end = text.indexOf('\n', pos);
    return end < 0 ? text.length : end + 1;
  };
  const whole = [];
  const shared = [];
  for (const [start, stop] of ranges) {
    const end = text[stop] === ',' ? stop + 1 : stop;
    if (
      text.slice(lineStart(start), start).trim() === '' &&
      text.slice(end, lineEnd(end)).trim() === ''
    ) {
      whole.push([lineStart(start), lineEnd(end)]);
    } else {
      shared.push(text.slice(start, stop));
    }
  }
  let next = text;
  for (const [from, to] of whole.sort((a, b) => b[0] - a[0])) {
    next = next.slice(0, from) + next.slice(to);
  }
  return { text: next, shared };
}

/**
 * The dependency rule's spec keeps allowlists by file and by module
 * (`MAY_QUERY`, `QUERY_ENGINES`) and fails on an entry whose file is gone:
 * the module's entries, and the spec without them.
 */
const GRAPH_SPEC = `${SRC}/module-graph.spec.ts`;

export function graphSpecEdit(ts, text, target) {
  const file = ts.createSourceFile(
    'module-graph.spec.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const found = [];
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isStringLiteral(node.name) &&
      under(node.name.text, target.id)
    ) {
      found.push(node);
    } else {
      ts.forEachChild(node, visit);
    }
  };
  visit(file);
  return {
    entries: found.map((n) => n.name.text),
    ...dropLines(
      text,
      found.map((n) => [n.getStart(file), n.getEnd()]),
    ),
  };
}

const KNIP = 'knip.jsonc';

/**
 * knip.jsonc's `entry`, `project` and `ignore` patterns that match files now
 * and would match none once the `gone` ones are (knip reports a pattern
 * matching nothing): the patterns, and the file without their lines.
 */
export function knipEdit(ts, root, text, gone) {
  const file = ts.parseJsonText(KNIP, text);
  const prop = (object, name) =>
    object?.properties?.find((p) => p.name?.text === name)?.initializer;
  const found = [];
  const workspaces = prop(file.statements[0]?.expression, 'workspaces');
  for (const workspace of workspaces?.properties ?? []) {
    for (const key of ['entry', 'project', 'ignore']) {
      for (const element of prop(workspace.initializer, key)?.elements ?? []) {
        if (!ts.isStringLiteral(element) || element.text.startsWith('!')) {
          continue;
        }
        const matched = files(root, element.text, workspace.name.text);
        if (matched.length && matched.every(gone)) found.push(element);
      }
    }
  }
  return {
    entries: found.map((e) => e.text),
    ...dropLines(
      text,
      found.map((e) => [e.getStart(file), e.getEnd()]),
    ),
  };
}

const CODE = '**/*.{ts,tsx,mts,cts,js,mjs,cjs,jsx,css}';

/** The npm package a bare specifier names (`a/b` is `a`, `@s/a/b` is `@s/a`; `@/…` is the web app's alias). */
const packageOf = (spec) =>
  /^(@[\w.-]+\/)?[\w.-]+/.test(spec) && !/^(@\/|node:|\.)/.test(spec)
    ? spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/')
    : undefined;

const packagesIn = (text) =>
  [
    ...text.matchAll(
      /(?:from|import|require|resolve|mock)\s*\(?\s*['"]([^'"\s]+)['"]/g,
    ),
  ]
    .map(([, spec]) => packageOf(spec))
    .filter(Boolean);

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * The npm dependencies only the removed files used, by workspace: a package
 * a removed file (or block) imports that nothing left in its workspace
 * imports, requires, resolves or mocks, nor tools/ (a tool may load a
 * workspace's package with createRequire), and that neither its
 * package.json scripts nor its JSON configs name; with its `@types/`
 * package. Read from the imports, not guessed from names.
 */
export function dependenciesOf(root, p, gone) {
  const changed = new Map(p.marked.map((m) => [m.file, m]));
  const tools = files(root, CODE, 'tools').flatMap((f) =>
    packagesIn(read(root, f)),
  );
  const found = [];
  for (const manifest of files(root, '{apps,packages}/*/package.json')) {
    const dir = path.dirname(manifest);
    const pkg = JSON.parse(read(root, manifest));
    const declared = { ...pkg.dependencies, ...pkg.devDependencies };
    const code = files(root, CODE, dir);
    const candidates = new Set(
      code
        .filter((f) => gone(f) || changed.has(f))
        .flatMap((f) => packagesIn(changed.get(f)?.original ?? read(root, f)))
        .filter((name) => name in declared),
    );
    if (candidates.size === 0) continue;
    const used = new Set([
      ...code
        .filter((f) => !gone(f))
        .flatMap((f) => packagesIn(changed.get(f)?.text ?? read(root, f))),
      ...tools,
    ]);
    const scripts = Object.values(pkg.scripts ?? {}).join('\n');
    const configs = files(root, '*.{json,jsonc}', dir)
      .filter((f) => f !== manifest)
      .map((f) => read(root, f))
      .join('\n');
    const unused = [...candidates].filter(
      (name) =>
        !used.has(name) &&
        !new RegExp(`(?<![\\w@/.-])${escape(name)}(?![\\w.-])`).test(scripts) &&
        !new RegExp(`"${escape(name)}[/"]`).test(configs),
    );
    const types = unused
      .map((name) => `@types/${name.replace(/^@/, '').replace('/', '__')}`)
      .filter((name) => name in declared);
    if (unused.length) {
      found.push({
        workspace: dir,
        name: pkg.name,
        packages: [...unused, ...types].sort(),
      });
    }
  }
  return found;
}

/**
 * What its README says about removing it (apps/api/AGENTS.md: a README says
 * "how to remove it"): the paragraph starting `Remove…:`, or the one under a
 * `## Remov…` heading. It may name a step no command does.
 */
export function removalNote(root, target) {
  const file = path.join(root, target.dir, 'README.md');
  if (!existsSync(file)) return undefined;
  const paragraphs = readFileSync(file, 'utf8').split(/\n\s*\n/);
  const at = paragraphs.findIndex((p) =>
    /^#+ Remov|(^|\. |\*\*)Remove[^:\n]*:/m.test(p),
  );
  if (at < 0) return undefined;
  const found = /^#+ /.test(paragraphs[at])
    ? paragraphs[at + 1]
    : paragraphs[at].slice(paragraphs[at].search(/(\*\*)?Remove[^:\n]*:/));
  return found?.replace(/\s+/g, ' ').trim();
}

/**
 * Everything `remove` needs to say or do, computed without touching a file.
 * A module's tables are kept unless `dropTables`; a feature's are dropped:
 * it is the project's own, and no release of the template migrates it.
 */
export async function plan(root, name, { dropTables = false } = {}) {
  root = path.resolve(root);
  const graph = await loadGraph(root);
  const ts = await loadTypeScript(root);
  const target = resolveName(root, name, graph.LEVELS);
  const keep = !dropTables && !target.id.startsWith('features/');
  const kept = keep ? keptFiles(root, target, graph) : [];
  const routes = routesOf(root, target);
  const web = webPart(root, target, routes, graph.LEVELS);
  const edges = graph.moduleGraph(path.join(root, SRC));
  const fixtures = existsSync(path.join(root, fixtureOf(target)))
    ? fixtureOf(target)
    : undefined;
  // An add-on's part is in the fixture generated with every add-on.
  const generated =
    target.id === `modules/${target.name}` &&
    existsSync(path.join(root, target.dir, `${target.name}.addon.js`)) &&
    existsSync(path.join(root, GENERATED_OPTIONS));
  // What is deleted (the generated fixture is written again from templates
  // the scans below still read).
  const removed = [
    target.dir,
    ...(fixtures ? [fixtures] : []),
    ...(generated ? [GENERATED] : []),
    ...web.remove,
  ];
  const gone = (file) => removed.some((r) => under(file, r));
  const p = {
    target,
    files: files(root, '**/*', target.dir).filter((f) =>
      statSync(path.join(root, f)).isFile(),
    ),
    dependents: [
      ...apiDependents(
        root,
        target,
        graph,
        await loadAddons(root),
        edges,
        keep,
      ),
      ...web.blockers,
    ],
    removeFirst: removalOrder(edges, target.id),
    appModule: appModuleEdit(ts, read(root, `${SRC}/app.module.ts`), target),
    graphSpec: existsSync(path.join(root, GRAPH_SPEC))
      ? graphSpecEdit(ts, read(root, GRAPH_SPEC), target)
      : undefined,
    knip: existsSync(path.join(root, KNIP))
      ? knipEdit(ts, root, read(root, KNIP), gone)
      : undefined,
    tables: tablesOf(root, target),
    keep,
    kept,
    env: envOf(root, target),
    routes,
    web: web.remove,
    marked: web.marked,
    docs: docsOf(root, target),
    rawSql: rawSqlEntries(root, target),
    note: removalNote(root, target),
    fixtures,
    generated,
  };
  // A kept file still imports its packages.
  p.dependencies = dependenciesOf(
    root,
    p,
    (file) => gone(file) && !kept.some((k) => k.from === file),
  );
  return p;
}

const KINDS = {
  module: 'module',
  app: 'app code',
  test: 'test',
  generator: 'feature generator',
  web: 'web app',
  'web-e2e': 'browser test',
  kept: 'tables kept from a removed module',
};

/** A refusal's way out: one line for each kind of place that uses the module. */
function hints(p) {
  const { id, name } = p.target;
  // A place inside a module removed first goes with it.
  const left = p.dependents.filter(
    (d) => !p.removeFirst.some((m) => under(d.by, `${SRC}/${m}`)),
  );
  const kinds = new Set(left.map((d) => d.kind));
  return [
    p.removeFirst.length &&
      `The modules that use it go first, in this order (each one's own tests go with it): pnpm module:remove ${p.removeFirst.join(' --apply, then ')} --apply. Or change them so they no longer import ${id}.`,
    (kinds.has('web') || kinds.has('web-e2e')) &&
      `A web file: put the part of it that only ${name} needs between \`// capability:${name} begin\` and \`// capability:${name} end\` (\`{/* … */}\` in JSX), so it goes with the module (a file marked whole goes too); change what the app needs without ${name} so it no longer uses it.`,
    kinds.has('test') &&
      `A test outside its folder: move what tests ${name} into ${p.target.dir}, or change the test so it no longer imports it.`,
    (kinds.has('app') || kinds.has('generator')) &&
      `App code or the feature generator: change it so it no longer imports ${id}.`,
    kinds.has('kept') &&
      `Tables kept from a removed module (${REMOVED}) use it: remove it without --drop-tables (what they use is kept too), or drop those first (docs/removing-a-module.md, "Its tables stay").`,
  ].filter(Boolean);
}

/** The dry run's text (and the first half of --apply's). */
export function describe(p) {
  const out = [];
  const list = (title, items) => {
    out.push(`\n${title}${items.length ? '' : ' none'}`);
    for (const item of items) out.push(`  ${item}`);
  };
  out.push(`Removing ${p.target.id} (${p.target.dir})`);
  if (p.dependents.length) {
    out.push(
      `\nREFUSED: ${p.dependents.length} place(s) use ${p.target.id}:`,
      ...p.dependents.map(
        (d) => `  ${KINDS[d.kind]}: ${d.by}${d.why ? ` (${d.why})` : ''}`,
      ),
      '\nWhat to do, then run this again:',
      ...hints(p).map((h) => `  - ${h}`),
    );
    return out.join('\n');
  }
  if (p.appModule.problems.length) {
    out.push(
      '\nREFUSED: app.module.ts names it where this tool does not edit:',
      ...p.appModule.problems.map((x) => `  ${x}`),
    );
    return out.join('\n');
  }
  if (p.note) out.push(`\nIts README: ${p.note}`);
  list(`Folder (${p.files.length} files):`, [p.target.dir]);
  list('Its test fixtures:', p.fixtures ? [p.fixtures] : []);
  if (p.generated) {
    list('Its add-on, gone from the fixture generated with every add-on:', [
      GENERATED,
    ]);
  }
  list('app.module.ts, lines removed:', [
    ...p.appModule.imports,
    ...p.appModule.removedComments,
    ...p.appModule.entries.map((e) => `${e},  (imports: [...])`),
  ]);
  if (p.appModule.comments.length) {
    list(
      'app.module.ts, comments above its entry that stay (delete one that was about it):',
      p.appModule.comments,
    );
  }
  const tables = p.tables.flatMap((t) =>
    t.names.map((n) => `${n}  (${t.file})`),
  );
  if (p.keep) {
    list(
      `Tables kept, with their files (no migration; a later release's migration of one still applies; --drop-tables drops them):`,
      [...tables, ...p.kept.map((k) => `${k.from} -> ${k.to}`)],
    );
  } else {
    list(
      `Tables dropped (the migration \`drizzle-kit generate\` writes, with their DATA${shipped(p) ? '; a later release whose migration changes one then fails at deploy, docs/upgrading.md' : ''}):`,
      tables,
    );
  }
  list(
    'Environment variables gone from env.example:',
    p.env.map((v) =>
      v.alsoIn.length
        ? `${v.name}  (stays: also ${v.alsoIn.join(', ')})`
        : v.name,
    ),
  );
  list(
    'Routes gone from the API and the typed client:',
    p.routes.map((r) => `${r.method} ${r.path}`),
  );
  list('Web app files removed (pages, nav entry, texts, tests):', p.web);
  list(
    `Web app blocks marked capability:${p.target.name}, removed:`,
    p.marked.map((m) => `${m.file} (${m.blocks})`),
  );
  list('Raw SQL allowlist entries removed:', p.rawSql);
  list(`${GRAPH_SPEC} allowlist entries removed:`, p.graphSpec?.entries ?? []);
  list(
    `${KNIP} patterns removed (they match only its files):`,
    p.knip?.entries ?? [],
  );
  list(
    'npm dependencies only it used, removed (pnpm remove):',
    p.dependencies.map((d) => `${d.name}: ${d.packages.join(', ')}`),
  );
  list(
    'Docs linking to it:',
    p.docs.links.map(
      (l) =>
        `${l.file}:${l.line} ${l.alone ? '(removed: its entry in a list)' : '(rewrite it)'}  ${l.text}`,
    ),
  );
  list(
    'PORTING.md lines naming it (review):',
    p.docs.porting.map((l) => `PORTING.md:${l.line} ${l.text}`),
  );
  return out.join('\n');
}

/** A module the template ships, whose tables its later releases may migrate (a feature is the project's own). */
const shipped = (p) => !p.target.id.startsWith('features/');

const refused = (p) =>
  p.dependents.length > 0 || p.appModule.problems.length > 0;

function pruneEmptyDirs(dir, stop) {
  while (under(dir, stop) && dir !== stop && existsSync(dir)) {
    if (readdirSync(dir).length > 0) return;
    rmdirSync(dir);
    dir = path.dirname(dir);
  }
}

/** What src/removed holds, said where a reader finds it. */
const REMOVED_README = `# Tables of removed modules

\`pnpm module:remove\` keeps a removed module's \`*.tables.ts\` here, with the
files of its folder they import: drizzle-kit (\`src/**/*.tables.ts\`) still
finds them, so no migration drops them and a later release's migration that
changes one still applies. Nothing imports them; the tables stay, empty
(docs/removing-a-module.md, "Its tables stay").
`;

/** The kept files moved to src/removed, and the imports of those already there re-pointed. */
function moveKept(root, kept) {
  const abs = (file) => path.join(root, file);
  const moved = new Map(kept.map((k) => [abs(k.from), abs(k.to)]));
  const before = existsSync(abs(REMOVED))
    ? files(root, '**/*.ts', REMOVED)
    : [];
  for (const { from, to } of kept) {
    mkdirSync(path.dirname(abs(to)), { recursive: true });
    writeFileSync(
      inside(root, to),
      repoint(read(root, from), abs(from), abs(to), moved),
    );
  }
  for (const file of before) {
    writeFileSync(
      inside(root, file),
      repoint(read(root, file), abs(file), abs(file), moved),
    );
  }
  if (!existsSync(abs(`${REMOVED}/README.md`))) {
    writeFileSync(inside(root, `${REMOVED}/README.md`), REMOVED_README);
  }
}

/** The file edits and deletions; the generators run after. */
export function applyEdits(root, p) {
  writeFileSync(path.join(root, SRC, 'app.module.ts'), p.appModule.text);
  if (p.kept.length) moveKept(root, p.kept);
  rmSync(inside(root, p.target.dir), { recursive: true });
  if (p.fixtures) rmSync(inside(root, p.fixtures), { recursive: true });
  for (const file of p.web) {
    rmSync(inside(root, file));
    pruneEmptyDirs(path.join(root, path.dirname(file)), path.join(root, WEB));
  }
  for (const { file, text } of p.marked) {
    writeFileSync(inside(root, file), text);
  }
  const byFile = Map.groupBy(
    p.docs.links.filter((l) => l.alone),
    (l) => l.file,
  );
  for (const [file, links] of byFile) {
    const drop = new Set(links.map((l) => l.line));
    const lines = read(root, file).split('\n');
    writeFileSync(
      inside(root, file),
      lines.filter((_, at) => !drop.has(at + 1)).join('\n'),
    );
  }
  if (p.rawSql.length) {
    const file = path.join(root, 'tools/ci/raw-sql.allow.json');
    const allowed = JSON.parse(readFileSync(file, 'utf8'));
    for (const key of p.rawSql) {
      const kept = p.kept.find((k) => k.from === key);
      if (kept) allowed[kept.to] = allowed[key];
      delete allowed[key];
    }
    writeFileSync(file, `${JSON.stringify(allowed, null, 2)}\n`);
  }
  if (p.graphSpec?.entries.length) {
    writeFileSync(inside(root, GRAPH_SPEC), p.graphSpec.text);
  }
  if (p.knip?.entries.length) writeFileSync(inside(root, KNIP), p.knip.text);
}

function run(
  root,
  command,
  args,
  onFailure = 'The files are already removed: fix the cause and run it, and the steps after it, by hand.',
) {
  console.log(`\n$ ${command} ${args.join(' ')}`);
  // stdin closed: a generator that would ask a question fails instead of
  // waiting for an answer no one gives.
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status ?? result.signal}). ${onFailure}`,
    );
  }
}

/**
 * What knip still reports once the module is gone: mostly what only it used
 * (an export of a shared file, a file it alone imported). Reported, not
 * removed: whether such an export is dead or kept for other callers
 * (`@public`) is the developer's call, and `knip --fix` removes only the
 * `export` keyword, which leaves unused code the lint then fails on.
 */
function knipAfter(root) {
  console.log('\n$ pnpm knip');
  return (
    spawnSync('pnpm', ['knip'], {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
    }).status === 0
  );
}

/**
 * The generated-feature fixture written again by the generator with the
 * options its drift test reads, now without the removed add-on.
 */
function regenerateFixture(root) {
  const options = JSON.parse(read(root, GENERATED_OPTIONS));
  rmSync(inside(root, GENERATED), { recursive: true, force: true });
  run(root, 'pnpm', [
    '--filter',
    'api',
    'feature:add',
    // The CLI takes them kebab-cased (skipImport is --skip-import).
    ...Object.entries(options).map(([key, value]) => {
      const flag = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      return value === true ? `--${flag}` : `--${flag}=${value}`;
    }),
  ]);
}

function newMigrations(root, before) {
  return files(root, '*/migration.sql', `${API}/drizzle`).filter(
    (file) => !before.includes(file),
  );
}

async function remove(root, name, { apply, dropTables }) {
  const p = await plan(root, name, { dropTables });
  const drops = !p.keep && p.tables.length > 0;
  console.log(describe(p));
  if (refused(p)) return 1;
  const steps = [
    ...(drops
      ? [
          'pnpm --filter api db:generate, before anything is deleted: a change of another table that has no migration yet gets its own',
        ]
      : []),
    ...(p.generated
      ? [
          `${GENERATED}, with the add-ons left (pnpm --filter api feature:add, ${GENERATED_OPTIONS})`,
        ]
      : []),
    ...(p.generated || p.fixtures
      ? [
          `pnpm --filter api db:generate:fixtures --name remove-${p.target.name}`,
        ]
      : []),
    ...(drops
      ? [`pnpm --filter api db:generate --name remove-${p.target.name}`]
      : []),
    'pnpm env:example',
    'pnpm client:generate',
    ...(p.web.length || p.marked.length
      ? ['the web route tree (apps/web/src/routeTree.gen.ts)']
      : []),
  ];
  console.log('\nThen regenerates:', ...steps.map((s) => `\n  ${s}`));
  if (!apply) {
    console.log('\nDry run: nothing changed. Run again with --apply to do it.');
    return 0;
  }
  if (drops) {
    // It may ask about such a change (a new table, or this one renamed?).
    run(
      root,
      'pnpm',
      ['--filter', 'api', 'db:generate'],
      'Nothing is removed yet: run it by hand, then this again.',
    );
  }
  applyEdits(root, p);
  console.log(
    `\nRemoved ${p.target.dir} and its lines${p.kept.length ? `; its tables' files kept in ${REMOVED}/${p.target.name}` : ''}.`,
  );
  for (const { name, packages } of p.dependencies) {
    run(root, 'pnpm', ['--filter', name, 'remove', ...packages]);
  }
  const before = files(root, '*/migration.sql', `${API}/drizzle`);
  if (drops) {
    run(root, 'pnpm', [
      '--filter',
      'api',
      'db:generate',
      '--name',
      `remove-${p.target.name}`,
    ]);
  }
  if (p.generated) regenerateFixture(root);
  // The fixtures' tables: what the regenerated fixture and the removed
  // module's own fixtures no longer have (drizzle-kit writes nothing when
  // nothing changed).
  if (p.generated || p.fixtures) {
    run(root, 'pnpm', [
      '--filter',
      'api',
      'db:generate:fixtures',
      '--name',
      `remove-${p.target.name}`,
    ]);
  }
  run(root, 'pnpm', ['env:example']);
  run(root, 'pnpm', ['client:generate']);
  if (p.web.length || p.marked.length) await regenerateRouteTree(root);
  const knipClean = knipAfter(root);
  const migrations = newMigrations(root, before);
  const bar = '!'.repeat(72);
  console.log(`\nDone. Still to check:`);
  if (migrations.length) {
    console.log(
      `\n${bar}\n  ${migrations.join(', ')} DROPS ${p.tables.flatMap((t) => t.names).join(', ')}.\n  Applied on the next deploy, it deletes those tables WITH THEIR DATA.\n  Export what must be kept first. Read the SQL before committing.${shipped(p) ? '\n  A later template release whose migration changes one of them then\n  fails at deploy (docs/upgrading.md): drop only if you take no more.' : ''}\n${bar}`,
    );
  }
  for (const line of [
    p.appModule.comments.length &&
      'app.module.ts: the comment(s) above its entry stayed; delete one that was about it.',
    p.docs.links.some((l) => !l.alone) &&
      'docs: the sentences linking to it (listed above) still do.',
    p.docs.porting.length && 'PORTING.md: the lines naming it (listed above).',
    p.note &&
      `its README's note (above): a step it names that this tool did not take is yours.`,
    [...(p.graphSpec?.shared ?? []), ...(p.knip?.shared ?? [])].length &&
      `${GRAPH_SPEC} or ${KNIP}: an entry for it shares its line with another; remove it by hand.`,
    !knipClean &&
      `knip: what it reports (above), most likely what only ${p.target.id} used. Delete it, or tag an export kept for other callers \`@public\` with the reason.`,
    'pnpm build && pnpm lint && pnpm typecheck && pnpm knip && pnpm test && pnpm test:e2e, then commit the removal with what was regenerated.',
  ].filter(Boolean)) {
    console.log(`  - ${line}`);
  }
  return 0;
}

/** Every module above core: its level, and who uses it (none: removable). */
export async function list(root) {
  root = path.resolve(root);
  const graph = await loadGraph(root);
  const addons = await loadAddons(root);
  const rows = [];
  for (const id of modulesIn(root, graph.LEVELS)) {
    const target = resolveName(root, id, graph.LEVELS);
    const routes = routesOf(root, target);
    const dependents = [
      ...apiDependents(root, target, graph, addons),
      ...webPart(root, target, routes, graph.LEVELS).blockers,
    ];
    rows.push({ id, dependents });
  }
  return rows;
}

function printList(rows) {
  const width = Math.max(...rows.map((r) => r.id.length));
  for (const { id, dependents } of rows) {
    const modules = dependents
      .filter((d) => d.kind === 'module')
      .map((d) => d.by);
    const others = dependents.length - modules.length;
    const used = [...modules, ...(others ? [`${others} other place(s)`] : [])];
    console.log(
      `${id.padEnd(width)}  ${used.length ? `used by ${used.join(', ')}` : 'removable'}`,
    );
  }
  console.log(
    '\npnpm module:remove <name> says what removing one does (a dry run), and every place that uses it.',
  );
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      apply: { type: 'boolean', default: false },
      'drop-tables': { type: 'boolean', default: false },
    },
  });
  const [command, name, ...rest] = positionals;
  if (command === 'list' && !name) {
    printList(await list(REPO));
    return 0;
  }
  if (command === 'remove' && name && rest.length === 0) {
    return remove(REPO, name, {
      apply: values.apply,
      dropTables: values['drop-tables'],
    });
  }
  console.error(
    'Usage: pnpm module:list | pnpm module:remove <name> [--apply] [--drop-tables]',
  );
  return 2;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
