# Release notes

Each release tag (`v0.10.0`) has a hand-written `<version>.md` here
(`0.10.0.md`), committed before the tag: what a project merging it must
know, which commit messages alone don't say. A project reads it from the tag
before merging (`git show v0.10.0:docs/releases/0.10.0.md`,
[upgrading](../upgrading.md)); the release's page on GitHub carries the same
text, its links opening the tag's files.

It has these sections, each left out when empty:

```markdown
# 0.10.0

## Breaking changes

What a project's code must change: a renamed export, a changed route or
response, a records engine change that generated features must follow, a
variable renamed or now required. One item each, with what to do.

## Manual steps

What no command does after the merge: a variable to set, a command to run
once, a file to delete.

## Migrations

Every migration the release adds, with the module whose tables it changes:

- `20261124222906_report-schedules-due-index`: `modules/reports`
  (`report_schedules`: index rebuilt). Kept tables of a removed module take
  it too.

## Modules

Modules added (on by default: `pnpm module:remove` drops one) or removed.
```

Releases up to v0.9.0 have none: their changes are in `git log` between
the tags.
