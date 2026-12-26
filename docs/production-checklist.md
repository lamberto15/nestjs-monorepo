# Production checklist

What to check before the first customer. Each line links to its details.

## Settings

- [ ] The three database roles are set, and the app's is not a superuser ([deployment](deployment.md#database-roles)).
- [ ] `APP_URL` is the public `https://` address.
- [ ] `DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS` are new ones, not those of development, and are stored outside the database ([encryption keys](encryption-keys.md)).
- [ ] `TRUST_PROXY` names your proxy only.
- [ ] `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set for the first start.
- [ ] With `TENANCY=multi`, `OPERATOR_TENANT` names the operators' tenant.
- [ ] Mail really arrives: `MAIL_TRANSPORT`, `MAIL_FROM`, and the domain's SPF and DKIM.
- [ ] Files are in S3 or on a shared volume.

## Services

- [ ] Redis keeps its data on disk and evicts nothing (`noeviction`).
- [ ] PostgreSQL has `synchronous_commit` on, and enough connections ([scaling](scaling.md#connections)).
- [ ] At least one worker runs. Without one, mail and webhooks wait forever.
- [ ] `node dist/migrate` runs before each release.

## Safety

- [ ] Backups of the database, the files **and the keys**, and one restore tried ([backup and restore](backup-and-restore.md)).
- [ ] The protections that are off by default are decided on ([security](security.md#off-until-you-turn-them-on)).
- [ ] Two-factor is required, at least for administrators.
- [ ] Everything on this host and its subdomains works over HTTPS: browsers will refuse plain HTTP there for two years ([security](security.md#https)).

## Watching it

- [ ] The balancer uses `/health/ready` ([health checks](deployment.md#health-checks)).
- [ ] Traces and metrics go somewhere ([observability](observability.md)).
- [ ] An alert on the outbox delay (`outbox_lag_seconds`): it is the first sign that background work is stuck.
- [ ] `node dist/cli diagnostics --test` passes: it tries each integration.

## The product

- [ ] The modules you don't use are removed ([removing a module](removing-a-module.md)).
- [ ] Your names, licence and `SECURITY.md` are in place ([renaming](getting-started.md#renaming)).
