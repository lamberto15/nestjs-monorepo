import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { catalog, pageOf, read, ROOT, slugify } from './.vitepress/pages.mjs';
import { parseSettings } from './.vitepress/settings.mjs';

// What the pages say is checked against the repository: a link, a command, a
// variable or a module that is not there fails.

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const tracked = git('ls-files', '--cached', '--others', '--exclude-standard')
  .split('\n')
  .filter((file) => file && existsSync(path.join(ROOT, file)));
// A release's notes say what was so then.
const pages = tracked.filter(
  (file) => file.endsWith('.md') && !file.startsWith('docs/releases/') && (pageOf(file) || /(^|\/)(AGENTS|README|SKILL)\.md$/.test(file)),
);

/** The file without its fenced blocks. */
const prose = (text) => text.replace(/^( *)```[\s\S]*?^\1```/gm, '');
/** Its fenced blocks and inline code. */
const code = (text) =>
  [...text.matchAll(/^( *)```[\s\S]*?^\1```/gm), ...prose(text).matchAll(/`[^`]+`/g)].map(([match]) => match);
const anchors = (file) =>
  new Set(
    [...prose(read(file)).matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
      slugify(heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('`', '')),
    ),
  );

it('every relative link opens a file, and its anchor a heading', () => {
  const wrong = [];
  for (const file of pages) {
    const text = prose(read(file)).replace(/`[^`\n]*`/g, '');
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^([a-z][a-z+.-]*:|\/)/i.test(href)) continue;
      const [to, anchor] = href.split('#');
      const target = to ? path.posix.join(path.posix.dirname(file), to) : file;
      if (!existsSync(path.join(ROOT, target))) wrong.push(`${file}: ${href}`);
      else if (anchor && target.endsWith('.md') && !anchors(target).has(anchor))
        wrong.push(`${file}: ${href} (no such heading)`);
    }
  }
  assert.deepEqual(wrong, []);
});

it('every pnpm command is a script of a package, or one of pnpm', () => {
  const PNPM = 'add audit create dlx exec fetch install remove setup update why'.split(' ');
  const scripts = new Map(
    ['.', 'apps/api', 'apps/web', 'apps/web-e2e', 'packages/ui', 'packages/api-client'].map((folder) => {
      const { name, scripts = {} } = JSON.parse(read(path.join(folder, 'package.json')));
      return [folder === '.' ? '' : name, Object.keys(scripts)];
    }),
  );
  const wrong = [];
  for (const file of pages) {
    for (const [command, filter, script] of code(read(file)).join('\n').matchAll(
      /\bpnpm (?:--filter[ =](\S+) )?(?:run )?([a-z][\w:-]*)/g,
    )) {
      if (PNPM.includes(script) || filter?.startsWith('<')) continue;
      const known = filter ? scripts.get(filter) : [...scripts.values()].flat();
      if (!known?.includes(script)) wrong.push(`${file}: ${command}`);
    }
  }
  assert.deepEqual(wrong, []);
});

it('every route is one the API has', () => {
  const { paths } = JSON.parse(read('packages/api-client/openapi.json'));
  const routes = Object.entries(paths).flatMap(([route, methods]) =>
    Object.keys(methods).map((method) => [method.toUpperCase(), ...route.split('/')]),
  );
  // A parameter is any name or an example of its value.
  const has = (method, route) => {
    const parts = [method, ...route.split('/')];
    return routes.some(
      (each) =>
        each.length === parts.length &&
        each.every((part, at) => (/[{:]/.test(part) ? part.replace(/\{\w+\}/, '') === '' || /[{:]/.test(parts[at]) : part === parts[at])),
    );
  };
  const wrong = [];
  for (const file of pages) {
    for (const [, method, route] of read(file).matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/v1\/[^\s`?]+)[^`]*`/g)) {
      // `/v1/<path>/{id}/tags` is a record's, `/v1/invoices` an example's.
      if (/[<…|[*]/.test(route) || EXAMPLES.test(route)) continue;
      if (!has(method, route)) wrong.push(`${file}: ${method} ${route}`);
    }
  }
  assert.deepEqual(wrong, []);
});
const EXAMPLES = /^\/v1\/(invoices|invoice-lines|customers|notes|orders|products|generated-items|test-items)\b/;

const source = tracked
  .filter((file) => /\.(ts|tsx|js|mjs|json|jsonc|ya?ml|sh|sql)$|(^|\/)(Dockerfile|env\.example)$/.test(file))
  .filter((file) => !/(^|\/)(pnpm-lock\.yaml|openapi\.json|snapshot\.json)$|^website\//.test(file))
  .map((file) => read(file))
  .join('\n');

it('every function, decorator and import the pages name is in the code', () => {
  const words = new Set(source.match(/[A-Za-z_$][\w$]*/g));
  const wrong = [];
  for (const file of pages) {
    const text = read(file);
    for (const block of code(text)) {
      if (block.startsWith('`') && !block.startsWith('```')) {
        for (const [, name] of block.matchAll(/(?<![\w$/-])@?([A-Za-z_$][\w$]*)\(/g))
          if (!words.has(name) && !ABSENT.has(name)) wrong.push(`${file}: ${name}()`);
        continue;
      }
      for (const [, names, from] of block.matchAll(/import (?:type )?\{([^}]+)\} from '([^']+)'/g)) {
        for (const name of names.split(',').map((each) => each.trim().replace(/^type | as .*$/g, '')).filter(Boolean)) {
          if (!words.has(name) && !EXAMPLE.test(name)) wrong.push(`${file}: import ${name}`);
          if (!from.startsWith('.')) continue;
          // Written from a feature or a module: its last folders name the file.
          const to = `${from.replace(/^(\.\.?\/)+/, '').replace(/\.js$/, '')}.ts`;
          if (!EXAMPLE.test(to) && !tracked.some((each) => each.endsWith(`/${to}`))) wrong.push(`${file}: ${from}`);
        }
      }
    }
  }
  assert.deepEqual([...new Set(wrong)], []);
});
// The records of the pages' samples.
// Named only to say they are not used here, or do not exist.
const ABSENT = new Set(['setHours', 'concurrently']);
const EXAMPLE = /invoice|customer|order|note|product|loyalty|tagsQuery|\bitem/i;

it('every variable is one the repository reads', () => {
  const settings = parseSettings(read('apps/api/env.example')).flatMap(({ variables }) =>
    variables.map(({ name }) => name),
  );
  const known = new Set([...settings, ...settings.map((name) => `${name}_FILE`), ...source.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)]);
  const wrong = [];
  for (const file of pages) {
    for (const [, name] of read(file).matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])(?:=[^`]*)?`/g)) {
      if (!known.has(name) && !name.startsWith('OTEL_')) wrong.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(wrong, []);
});

it('the catalog lists every module once', () => {
  const folders = tracked
    .map((file) => /^apps\/api\/src\/((?:core|iam|modules)\/[^/]+)\/README\.md$/.exec(file)?.[1])
    .filter(Boolean);
  const listed = catalog().flatMap(({ modules }) => modules.map(({ level, name }) => `${level}/${name}`));
  assert.deepEqual(listed.toSorted(), folders.toSorted());
});

const SHAPE = ['What it does', 'Use it', 'Routes', 'Settings', 'Limits', 'Remove it'];

it("every module's README has the same shape", () => {
  const wrong = [];
  for (const { level, name } of catalog().flatMap(({ modules }) => modules)) {
    const file = `apps/api/src/${level}/${name}/README.md`;
    const text = prose(read(file));
    const headings = [...text.matchAll(/^## (.+)$/gm)].map(([, heading]) => heading);
    const known = headings.filter((heading) => SHAPE.includes(heading));
    const problems = [
      !/^# .+\n\n[^#\s|-]/.test(text) && 'starts with its name, then a sentence',
      known.join() !== SHAPE.filter((heading) => known.includes(heading)).join() && `order: ${known.join(', ')}`,
      headings[0] !== 'What it does' && 'its first section is "What it does"',
      level === 'core' ? known.includes('Remove it') && 'core is never removed' : headings.at(-1) !== 'Remove it' && 'its last section is "Remove it"',
    ].filter(Boolean);
    if (problems.length) wrong.push(`${file}: ${problems.join('; ')}`);
  }
  assert.deepEqual(wrong, []);
});

it("a module's README lists its variables, with their defaults", () => {
  const wrong = [];
  for (const { id, variables } of parseSettings(read('apps/api/env.example'))) {
    const file = `apps/api/src/${id}/README.md`;
    const rows = new Map(
      [...read(file).matchAll(/^\| `([A-Z][A-Z0-9_]*)` +\| (.*?) +\|/gm)].map(([, name, value]) => [name, value]),
    );
    for (const { name, value, required } of variables) {
      // One with no fixed default says what happens: none, on outside production.
      const expected = required ? 'required' : value ? `\`${value}\`` : rows.get(name);
      if (!expected || rows.get(name) !== expected)
        wrong.push(`${file}: ${name} is ${rows.get(name) ?? 'missing'}, expected ${expected ?? 'a row'}`);
    }
  }
  assert.deepEqual(wrong, []);
});
