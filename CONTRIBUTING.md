This is how to contribute to the `nestjs-monorepo` template: a project made from it replaces this file with its own.

# Contributing

Open an issue before a pull request. The template stays generic: a change goes
in when most projects would use it ([AGENTS.md](AGENTS.md), "Decisions").
A security problem goes to [SECURITY.md](SECURITY.md), not to an issue.

- **Setup:** [docs/development.md](docs/development.md#setup).
- **Rules of the code:** [AGENTS.md](AGENTS.md#rules).
- **Checks:** run what your change needs
  ([docs/development.md](docs/development.md#tests)); CI runs the whole suite
  ([docs/ci.md](docs/ci.md)).
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org),
  checked by the git hooks `pnpm install` sets up.
