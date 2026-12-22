// A feature's name in every form the generated files use: plural and
// kebab-case (`invoice-lines`) for the module, table, service and
// controller, singular for what is about one record.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** `invoice-lines` → `invoice-line`; null when it doesn't look plural. */
export function singularize(plural) {
  if (/(ss|us|is)$/.test(plural)) return null; // address, status, analysis: give --singular
  if (/[^aeiou]ies$/.test(plural)) return plural.replace(/ies$/, 'y');
  if (/(ches|shes|xes|zes|sses)$/.test(plural))
    return plural.replace(/es$/, '');
  if (plural.endsWith('s')) return plural.slice(0, -1);
  return null;
}

const capital = (word) => word[0].toUpperCase() + word.slice(1);
const camel = (kebab) =>
  kebab
    .split('-')
    .map((word, i) => (i === 0 ? word : capital(word)))
    .join('');
const pascal = (kebab) => kebab.split('-').map(capital).join('');

/** JavaScript's reserved words: no variable takes one. */
const KEYWORDS = new Set(
  'await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield'.split(
    ' ',
  ),
);

/** Taken without a route in the document below: the docs' page, the probes, the comments add-on's class and table. */
const RESERVED = new Set(['api', 'comments', 'health']);

/** The app's routes, as `pnpm client:generate` writes them. */
const OPENAPI = join(
  import.meta.dirname,
  '../../../../packages/api-client/openapi.json',
);
const FEATURES = join(import.meta.dirname, '../../src/features');

/** Refuses a feature's name the app has already, naming the route it would clash with. */
export function assertFree(plural) {
  let paths = {};
  try {
    ({ paths } = JSON.parse(readFileSync(OPENAPI, 'utf8')));
  } catch {
    // No client, or its conflict markers mid-merge (docs/upgrading.md): the
    // app itself doesn't start with a route taken twice (http-setup.ts).
  }
  // A feature's own route is no clash: its files "exist already" where they do,
  // and the generator's tests write one of any name to an empty tree.
  const route =
    !existsSync(join(FEATURES, plural)) &&
    Object.keys(paths).find(
      (path) => path.split('/').find((s) => s && !/^v\d+$/.test(s)) === plural,
    );
  if (route || RESERVED.has(plural)) {
    throw new Error(
      route
        ? `"${plural}" is taken by the app's route ${route}; choose another name (or, if that route is gone, run \`pnpm client:generate\` first).`
        : `"${plural}" is taken by the app's own pages and modules; choose another name.`,
    );
  }
}

/** Every form of a feature's name; throws with what to do when it isn't plural kebab-case. */
export function names(plural, singularOverride) {
  if (typeof plural !== 'string' || !KEBAB.test(plural)) {
    throw new Error(
      `"${plural}": a feature's name is plural, lowercase words joined by "-" (invoices, invoice-lines).`,
    );
  }
  const singular = singularOverride || singularize(plural);
  if (!singular || singular === plural) {
    throw new Error(
      `"${plural}": its singular can't be derived; give it with --singular.`,
    );
  }
  if (!KEBAB.test(singular)) {
    throw new Error(`--singular "${singular}": lowercase words joined by "-".`);
  }
  // Their camelCase names are variables of the generated code (`const case = …`).
  for (const name of [camel(plural), camel(singular)]) {
    if (KEYWORDS.has(name)) {
      throw new Error(
        `"${plural}": "${name}" is a JavaScript keyword the generated code can't name a variable; choose another name (tickets, issues).`,
      );
    }
  }
  const words = singular.split('-').join(' ');
  return {
    plural, // invoice-lines: the folder, the plural files, the URL path
    singular, // invoice-line: the single-record files
    pluralCamel: camel(plural), // invoiceLines: the table's constant
    singularCamel: camel(singular), // invoiceLine
    Plural: pascal(plural), // InvoiceLines: module, service, controller
    Singular: pascal(singular), // InvoiceLine: the permission subject
    PLURAL: plural.split('-').join('_').toUpperCase(), // INVOICE_LINES: the web app's constants
    SINGULAR: singular.split('-').join('_').toUpperCase(), // INVOICE_LINE
    table: plural.split('-').join('_'), // invoice_lines
    nouns: plural.split('-').join(' '), // invoice lines
    noun: words, // invoice line
    aNoun: `${/^[aeiou]/.test(singular) ? 'an' : 'a'} ${words}`,
  };
}

/** `dueOn` → `Due on`: a label. */
export const label = (name) => {
  const spaced = name.replace(/[A-Z]/g, (l) => ` ${l.toLowerCase()}`);
  return spaced[0].toUpperCase() + spaced.slice(1);
};
/** `InvoiceLine` → `invoice-line`: where a subject's texts are (iam/access, permission-catalog.ts). */
export const kebabOf = (subject) =>
  subject.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
