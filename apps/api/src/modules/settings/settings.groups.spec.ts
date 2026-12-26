import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = join(import.meta.dirname, '../..');
const texts = join(src, '../../web/src/locales/en');

const read = (name: string) => {
  const file = join(texts, `${name}.json`);
  return (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) as {
    settingsGroup?: string;
    groups?: Record<string, string>;
  };
};

// The web app shows the prefix of the key where no text names it (README.md, "The settings page").
it("has a name on the settings page for every module's settings", async () => {
  const groups = new Set<string>();
  for (const file of globSync('{core,iam,modules}/**/*.setting{,s}.ts', {
    cwd: src,
  })) {
    const exported = (await import(join(src, file))) as Record<string, unknown>;
    for (const value of Object.values(exported)) {
      const { key, schema } = (value ?? {}) as {
        key?: string;
        schema?: object;
      };
      if (key && schema) groups.add(key.split('.')[0]!);
    }
  }
  expect(groups).toContain('money');
  const { groups: named = {} } = read('settings');
  expect(
    [...groups].filter(
      (group) =>
        !named[group] &&
        !read(group.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`))
          .settingsGroup,
    ),
  ).toEqual([]);
});
