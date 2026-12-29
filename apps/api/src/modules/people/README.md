# People

The directory of a tenant's people and units, for pickers and mentions. It gives a key and a name, never an address or a role.

## What it does

- **Search people** by name, or **name the keys** records hold (an author, an owner).
- **List units** with their place in the tree, without their members.
- **Each person has `avatarUrl`:** a path, or `null` for none and for an API client.
- **Names actors** in the audit log, revisions and comments.

## Use it

```http
GET /v1/people?q=maya
```

```ts
// imports: [PeopleModule]
constructor(private readonly people: PeopleService) {}

const names = await this.people.names(['user:<id>', 'client:<id>']); // Map key → name or null
```

| Method | Gives |
| --- | --- |
| `names(keys)` | a map of key to name or `null`, one query per kind |
| `named(keys)` | the people behind the keys, unknown ones left out |
| `directory(q, limit)` | active members by name |
| `keysOfEmails(emails, among)` | keys for addresses, only among keys already known, so it never tells whether an address belongs to anyone |
| `principal(key)` | the active member or API client behind a key, to check what a push may show them |

`PeopleService` is the `@ActorNameSource()` of the audit log.

## Routes

Every member of the tenant may call them. An API key reads the units, and is refused the people.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/people` | any member | names and keys, by `q` or by `key` |
| `GET /v1/organizational-units` | any member, any API client | units, newest first, in cursor pages |

`GET /v1/people`:

- `q`: a part of a name, any case (`%` and `_` are themselves). Active members only, by name.
- `key=user:<id>,client:<id>`: these names, in the order asked. Members, former members and API clients of the tenant.
- A key with no name in the tenant is left out, so the answer never tells it from one that doesn't exist.
- `limit` (default 10). Send `q` or `key`, not both (400 `validation_failed`).

`GET /v1/organizational-units`:

- Returns id, type, name, parent and depth.
- `q`, `id=<id>,<id>`, `limit`, `cursor`.
- `creates=Invoice`: only units where you may create one, which is what a new record's `unitId` takes ([records](../records/README.md)). `limited` says whether it must be in one of them.
- An API client limited to a unit gets that unit alone. The others get every unit, whatever their role: a name, never a member.

Both answer 403 `tenant_required` when your session acts in no tenant. Managing units stays on `/v1/access/organizational-units`.

## Limits

- `q` is 1 to 100 characters. `limit` and `key` take at most 20.
- Units pages hold 50 by default, 100 at most.

## Remove it

`pnpm module:remove people` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove modules/comments and modules/documents first, then edit the web app files the command names.
