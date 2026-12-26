import type { INestApplicationContext } from '@nestjs/common';
import { CommandFactory, CommandRunnerService } from 'nest-commander';

vi.hoisted(() => {
  Object.assign(process.env, {
    // As cli.ts sets them.
    APP_ROLE: 'api',
    FIRST_START_SEED: 'off',
    SCHEDULER: 'off',
    OUTBOX_RELAY: 'off',
    WEBHOOKS_WORKER: 'off',
    DATA_ENCRYPTION_KEYS: 'ZmFrZS10ZXN0LWtleS1mb3ItdGhlLWNsaS1lMmUtMDE=',
    BLIND_INDEX_KEYS: 'ZmFrZS10ZXN0LWluZGV4LWtleS1jbGktZTJlLTAxMDE=',
    REDIS_PREFIX: `test-cli-module-${process.pid}-${Date.now()}`,
  });
});

/** What nest-commander builds from the `@Command()` providers it finds (commander's program). */
interface Program {
  commands: {
    name(): string;
    registeredArguments: {
      name(): string;
      required: boolean;
      variadic: boolean;
    }[];
    options: { flags: string }[];
  }[];
}

/**
 * `pnpm ops` boots CliModule as run.ts does: the app, whose modules bring
 * their own commands. Every command, its arguments and its options, as
 * they were when src/cli named the modules: one that is missing here is a
 * module whose commands nest-commander no longer finds.
 */
describe('the operator CLI (e2e)', () => {
  let app: INestApplicationContext;

  beforeAll(async () => {
    const { CliModule } = await import('./cli.module.js');
    app = await CommandFactory.createWithoutRunning(CliModule, {
      logger: false,
      cliName: 'ops',
      usePlugins: false,
    });
  });
  afterAll(() => app?.close());

  it('has every command of the app and its modules', () => {
    // nest-commander keeps commander's program private and exports no token for it.
    const { commander } = app.get(CommandRunnerService) as unknown as {
      commander: Program;
    };
    const commands = commander.commands
      .map((command) =>
        [
          command.name(),
          ...command.registeredArguments.map((argument) => {
            const name = `${argument.name()}${argument.variadic ? '...' : ''}`;
            return argument.required ? `<${name}>` : `[${name}]`;
          }),
          ...command.options.map((option) => option.flags),
        ].join(' '),
      )
      .sort();
    expect(commands).toEqual([
      'account:erase <email> -y, --yes',
      'admin:create <email> -t, --tenant <tenant> -n, --name <name> -y, --yes',
      'backlog:count -t, --tenant <tenant> -g, --global --topic <topic> --template <mail> -b, --before <date> -y, --yes',
      'backlog:discard <target> -t, --tenant <tenant> -g, --global --topic <topic> --template <mail> -b, --before <date> -y, --yes',
      'backlog:retry <target> -t, --tenant <tenant> -g, --global --topic <topic> --template <mail> -b, --before <date> -y, --yes',
      'dead-letter:discard [ids...] --all -y, --yes',
      'dead-letter:list',
      'dead-letter:retry [ids...] --all -y, --yes',
      'diagnostics -t, --test',
      'keys:generate',
      'keys:reencrypt -y, --yes',
      'keys:status',
      'notifications:settle <email> -b, --before <date> -y, --yes',
      'queue:list',
      'queue:pause <name> -y, --yes',
      'queue:resume <name> -y, --yes',
      'queue:retry-failed <name> -y, --yes',
      'setting:delete <key> -t, --tenant <tenant> -p, --platform -y, --yes',
      'tenant:create <slug> -n, --name <name> -a, --admin <email> -y, --yes',
      'tenant:export <tenant> -o, --out <path> -y, --yes',
      'tenant:freeze <tenant> -y, --yes',
      'tenant:import <archive> -k, --key-file <path> -y, --yes',
      'tenant:list',
      'tenant:moved <tenant> --erase-accounts -y, --yes',
      'tenant:thaw <tenant> -y, --yes',
      'user:list <tenant>',
      'user:remove-mfa <email> -y, --yes',
      'user:reset-password <email> -y, --yes',
      'user:unlock <email> -y, --yes',
    ]);
  });
});
