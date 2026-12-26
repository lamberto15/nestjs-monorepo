// The settings page, from apps/api/env.example (itself generated from the
// modules' *.config.ts, `pnpm env:example`).

/** `# --- core/database ---`, then each variable under the comments that describe it. */
export function parseSettings(text) {
  const modules = [];
  let comments = [];
  for (const line of text.split('\n')) {
    const heading = /^# --- (\S+) ---$/.exec(line);
    const variable = /^(# )?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (heading) {
      modules.push({ id: heading[1], variables: [] });
      comments = [];
    } else if (variable && modules.length) {
      const [, optional, name, value] = variable;
      const note = (start) => comments.some((comment) => comment.startsWith(start));
      modules.at(-1).variables.push({
        name,
        value,
        required: note('Required.'),
        secret: note('Secret:'),
        optional: Boolean(optional),
        text: comments.filter((comment) => !/^(Required\.|Secret:)/.test(comment)).join(' '),
      });
      comments = [];
    } else if (line.startsWith('# ')) comments.push(line.slice(2));
    else comments = [];
  }
  return modules;
}

export function settingsPage(text) {
  const modules = parseSettings(text);
  const count = modules.reduce((sum, { variables }) => sum + variables.length, 0);
  return `---
editLink: false
---

# Settings

Every environment variable of the API and the worker: ${count}, by the module that reads them. In development they are in \`apps/api/.env\`, which \`pnpm run setup\` writes. A wrong value stops the start and names the variable.

- **Required** ones have no default.
- A **secret** one also takes \`<NAME>_FILE\`, the path of a file that holds the value.

This page is generated from [\`apps/api/env.example\`](../../apps/api/env.example). How a module declares a variable: [core/config](../../apps/api/src/core/config/README.md).

${modules
  .map(
    ({ id, variables }) => `## ${id}

[What the module does](../../apps/api/src/${id}/README.md)

${variables.map(entry).join('\n')}`,
  )
  .join('\n\n')}
`;
}

function entry({ name, value, required, secret, text }) {
  const facts = [
    required && 'required',
    secret && 'secret',
    !required && (value ? `default \`${value}\`` : 'no default'),
  ].filter(Boolean);
  return `- **\`${name}\`** (${facts.join(', ')}): ${text}`;
}
