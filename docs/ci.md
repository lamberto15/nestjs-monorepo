# CI and the image

The GitHub Actions workflows the template ships, and what you do with them.

| Workflow | Runs | Does |
| --- | --- | --- |
| `.github/workflows/ci.yml` | Pull requests, pushes to `main`, manual runs, nightly | Checks only |
| `.github/workflows/publish.yml` | After CI passes on a push to `main`, and on `v*` and `app-v*` tags | [Publishes the image](#publishing-the-image) |
| `.github/workflows/release.yml` | `v1.2.3` tags, in the template's repository only | [Releases the template](#releasing-the-template) <!-- template-only --> |
| `.github/workflows/docs.yml` | Pull requests, pushes to `main`, `v*` tags and manual runs, in the template's repository only | [Publishes this site](#publishing-the-site) <!-- template-only --> |
| `.github/workflows/starter.yml` | Pull requests and pushes to `main`, in the template's repository only | [Tries the copy a new project gets](#releasing-the-template) <!-- template-only --> |

Deploying the image is up to you. There are no deploy workflows, load tests or monitoring, on purpose.

## In your project

- Require the `ci` check in your branch protection rules.
- Deploy the image `publish.yml` pushes, by version or by `sha-<commit>`.
- Tag your own versions `v1.2.3` ([upgrading](upgrading.md#your-own-version-tags)).
- Watch for the issue the nightly scan opens.
- If pushes to `main` can reach a deployment, make the [migration lint](#migration-lint) blocking.

## CI jobs

| Job | Runs |
| --- | --- |
| `verify` | Build, lint, type check and unit tests, plus the checks below |
| `e2e` | `pnpm --filter api test:e2e --coverage` on PostgreSQL, Redis and Garage (for the S3 disk) |
| `web-e2e` | `pnpm test:e2e:web`: Playwright on the built API serving the built web app |
| `security` | Trivy: secrets, and high or critical misconfigurations |
| `image` | Builds the Dockerfile, without pushing |
| `ci` | Fails unless `verify`, `e2e`, `web-e2e`, `security` and `image` all succeed. Require this one |
| `images` | Reads the PostgreSQL and Redis images from `compose.dev.yaml`, so CI and development match |
| `advisories` | Nightly only, outside `ci`: `pnpm audit --prod --audit-level high` and Trivy on the image (fixable high or critical). A failure opens or updates one issue |

- **Coverage:** e2e coverage is gated by `apps/api/vitest.config.e2e.ts` and shown in the job summary.
- **Database role:** the e2e tests need one that may create databases and roles (`TEST_DATABASE_URL`).
- **Cancelling:** a newer push to a pull request replaces its run. A run on `main` finishes.

## The checks in `verify`

| Check | Command | When it fails |
| --- | --- | --- |
| Raw SQL | `node tools/ci/raw-sql.mjs` (`pnpm raw-sql`) | [Below](#raw-sql) |
| Dead code | `pnpm knip` | [Static checks](development.md#static-checks) |
| API coverage | `pnpm --filter api test:cov` | [Coverage](testing.md#coverage) |
| Web coverage and bundle budget | `test:cov` and `size` of `@nestjs-monorepo/web` | Add tests, or shrink the bundle |
| `env.example` | `pnpm env:check` | Run `pnpm env:example` and commit |
| Typed client | `pnpm client:check` | Run `pnpm client:generate` and commit |
| Tools | `pnpm test:tools` | Includes removing a real module in a copy |
| Migrations lint | `tools/migration-lint` | [Migration lint](#migration-lint) |
| Migrations match the tables | `drizzle-kit check`, `db:generate`, `db:generate:fixtures` | Run `pnpm --filter api db:generate` (or `db:generate:fixtures`) and commit |
| A generated feature | `pnpm feature:add`, then its types and tests | The generator and the app no longer agree |

## Raw SQL

The check counts, per file of `apps/api/src`, the forms that bypass Drizzle's query builder: ``.execute(sql`…`)``, `sql.raw()` and the driver's `pool.query()` or `client.query()`. `sql` fragments inside a builder query don't count.

A file may hold only what `tools/ci/raw-sql.allow.json` grants it, with a reason: advisory locks, `set_config`, system catalogs, roles and grants. A new file or a higher count fails. A lower count also fails until you lower the list.

## Migration lint

`tools/migration-lint` reads the migrations added under `apps/api/drizzle/` with squawk. It reports what breaks the release before them:

- drops, renames and type changes
- `SET NOT NULL`, or a `NOT NULL` column without a default
- dropped defaults and constraints
- `TRUNCATE`, and `DELETE` or `UPDATE` without `WHERE`

Each finding goes to the job summary with its file and line.

| Event | Compares with | A finding |
| --- | --- | --- |
| Pull request | Its base branch | Fails the job |
| Push to `main` | `main` before the push | Warns only |

- **A reviewed destructive step** on a pull request takes the `destructive-migration` label. Add it after the last push, then re-run the job.
- **Block pushes too:** set `MIGRATION_LINT_FAIL` to `on` for them in `ci.yml`, or land changes through pull requests.
- **Always failing:** an edited, deleted or renamed merged migration, and a `squawk-ignore` comment.
- **After a force push** the job fails. Lint by hand: `node tools/migration-lint/lint.mjs --base <the last commit deployed>`.
- **A push that creates the branch** is skipped.
- **Its tests** need Docker with a working bind mount. Without one they fail locally and run in CI.

## Updates

Actions are pinned to a full commit SHA, with the release in a comment. Dependabot (`.github/dependabot.yml`) raises npm (grouped), the Dockerfile's base images, `compose.dev.yaml` and the actions weekly. It waits 3 days after a release, except for security updates.

## The image

The `Dockerfile` has a build stage and a final stage with production dependencies only, running as `node`. Base images are pinned by digest. To run it: [deployment](deployment.md#the-image).

## Publishing the image

`publish.yml` pushes to `ghcr.io/<owner>/<repo>`:

| Trigger | Result |
| --- | --- |
| CI passed on a push to `main` | Builds and pushes `sha-<commit>`. Moves `main` to it if the commit is still `main`'s head |
| Tag `v1.2.3` or `app-v1.2.3` | Builds nothing. Tags that commit's `sha-<commit>` image `1.2.3` and `1.2` |

- **A tag is refused** when its commit has no image: it is not on `main`, its CI failed, or the image is still publishing. Push the tag again once the image exists.
- **No `latest`:** a deployment names the version it runs.
- **In each image:** its commit (`GIT_SHA`, `org.opencontainers.image.revision`), the `version` of the root `package.json` when it has one (`APP_VERSION`), a provenance attestation and an SBOM.
- **Who may pull** is the package's visibility on GitHub. A host pulls a private one with a token that may read packages.

<!-- template-only begin -->

## Releasing the template

This is for the template's maintainer. `release.yml` runs only in the template's repository. On a `v1.2.3` tag it pushes the clean copy a new project starts from (the branch `starter` and the tag `template/v1.2.3`), publishes `create-nestjs-monorepo@1.2.3` to npm and creates the GitHub release.

`starter.yml` makes that copy from every push, creates a project from it and runs its checks.

It needs all of these:

- CI passed on a push of the tagged commit.
- The tag is `template.json`'s version.
- `docs/releases/1.2.3.md` exists: it becomes the release's notes ([upgrading](upgrading.md)).
- The package's tests pass.

npm's trusted publishing is used, so no token is stored. Set it up once on npmjs.com: the package's "Trusted publisher" names this repository and `release.yml`. A version already on npm is not published again.

## Publishing the site

Also for the maintainer. `docs.yml` builds `website/` and checks the pages against the code on every pull request and push. On a `v*` tag, or a manual run, it also publishes them to GitHub Pages. So the site describes the newest release, not `main`.

Pages must be on, with **GitHub Actions** as its source, and its `github-pages` environment must allow the tags `v*`.

<!-- template-only end -->
