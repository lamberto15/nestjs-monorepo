// The API reference, from packages/api-client/openapi.json (itself generated
// from the code, `pnpm client:generate`): a list of the routes as a page, for
// the site's search and for agents, and Scalar for their fields.

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/** `[{ tag, routes: [{ method, path, summary }] }]`, by tag. */
export function routesOf({ paths }) {
  const tags = new Map();
  for (const [path, operations] of Object.entries(paths)) {
    for (const method of METHODS) {
      const operation = operations[method];
      if (!operation) continue;
      const tag = operation.tags?.[0] ?? 'other';
      if (!tags.has(tag)) tags.set(tag, []);
      tags.get(tag).push({ method: method.toUpperCase(), path, summary: operation.summary });
    }
  }
  return [...tags]
    .map(([tag, routes]) => ({ tag, routes }))
    .sort((a, b) => a.tag.localeCompare(b.tag, 'en'));
}

export function routesPage(document, explorer) {
  const tags = routesOf(document);
  const count = tags.reduce((sum, { routes }) => sum + routes.length, 0);
  const about = new Map(document.tags?.map(({ name, description }) => [name, description]));
  return `---
editLink: false
---

# API reference

Every route the API has with all modules on: ${count}, by tag. What they share (sign-in, paging, filters, errors, limits) is in [API conventions](../../docs/api-conventions.md).

- **Fields, bodies and responses:** [the full reference](${explorer}).
- **For a client generator or an agent:** [openapi.json](${explorer}openapi.json).
- **Of your own project:** http://localhost:3000/api while \`pnpm dev\` runs, or \`packages/api-client/openapi.json\`. Your own features are in both.

A record that \`pnpm feature:add\` makes brings its own routes, so there are none for \`customers\` or \`invoices\` here.

${tags
  .map(
    ({ tag, routes }) => `## ${tag}
${about.get(tag) ? `\n${about.get(tag)}.\n` : ''}
${routes.map(({ method, path, summary }) => `- \`${method} ${path}\`${summary ? `: ${summary}` : ''}`).join('\n')}`,
  )
  .join('\n\n')}
`;
}

/** The page of Scalar's own build. Nothing leaves the browser: no test requests (there is no server), telemetry or agent. */
export const EXPLORER_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>API reference | nestjs-monorepo</title>
  </head>
  <body>
    <div id="app">
      <p style="font: 16px/1.6 system-ui; padding: 2rem">
        Loading the reference (1.6 MB)… The <a href="../api-reference">list of routes</a> opens at once.
      </p>
    </div>
    <script src="scalar.js"></script>
    <script>
      Scalar.createApiReference('#app', {
        url: 'openapi.json',
        theme: 'default',
        withDefaultFonts: false,
        hideTestRequestButton: true,
        hideClientButton: true,
        showDeveloperTools: 'never',
        telemetry: false,
        agent: { disabled: true },
        mcp: { disabled: true },
      });
    </script>
  </body>
</html>
`;
