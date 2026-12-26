# How records work

A record is a business object of yours: a customer, an invoice, a ticket. Most of what an application does with one is the same every time: lists, filters, permissions, an audit trail, a recycle bin. The records engine does that part once, so your code is only what is particular to your business.

## You declare it, the engine derives it

One file says what the record is:

```ts
export const CUSTOMER = defineRecord({
  subject: 'Customer',
  path: 'customers',
  noun: 'customer',
  table: 'customers',
  softDelete: true,
  unit: false,
  fields: {
    name: field.string().searchable().sortable(),
    email: field.string().optional().searchable(),
    tier: field.enum(['free', 'pro', 'enterprise']).sortable(),
    notes: field.text().optional().searchable(),
  },
});
```

```mermaid
flowchart LR
  D["customer.record.ts<br/>what a customer is"] --> T["Table, indexes"]
  D --> S["Request and<br/>response schemas"]
  D --> L["Filters, sorts"]
  D --> P["Permissions"]
  D --> R["Store<br/>reads and writes"]
```

From it come the table and its indexes, the request and response schemas, the filters and sorts of the list, the permissions, and the store that reads and writes.

The generator writes this file and eight small ones around it: table, schemas, list, permissions, policy, service, controller, module. They are ordinary NestJS code in your repository. Nothing is hidden at runtime, and you edit any of them.

## What every write does

Whoever writes (the API, an import, a bulk change, an automation), the store does all of this in one transaction:

1. asks the hooks, which may refuse or fill in values;
2. writes the row, in the caller's tenant;
3. writes the audit entry, field by field;
4. publishes a domain event, delivered only if the transaction commits.

```mermaid
flowchart TD
  subgraph tx ["One transaction"]
    H["Hooks: may refuse, may add values"] --> R["The row"]
    R --> A["The audit entry"]
    A --> E["The event"]
  end
  W["API, import, bulk change, automation"] --> H
  E -->|"after the commit"| S["Webhooks and your own handlers"]
```

A delete goes to the recycle bin, unless the record has none.

## Three layers decide who may do what

- **Permissions** say what a role may do: "read every customer", "change their own". Administrators edit them in the app.
- **The policy** asks about one record: may this caller change *this* customer?
- **Field permissions** hide or protect single fields.

A condition such as "their own" is written once. It checks one record, and it also becomes the SQL filter of a list, so the two can't disagree.

## Add-ons

Tags, comments, attachments, approvals, revisions, imports and exports are add-ons: modules a record opts into with one line of its module.

```ts
imports: [
  // …
  TagsModule.forRecord(CUSTOMER),
  CommentsModule.forRecord(CUSTOMER),
],
```

![A customer with tags and comments](images/record-comments-light.webp)

An add-on brings its own routes and tables, and joins the record's writes through hooks. The engine doesn't know any of them, so removing one is removing its line.

The ones to choose from: [modules, "Record add-ons"](modules.md#record-add-ons).

## Where your code goes

| Your rule | Goes in |
| --- | --- |
| Must hold on every write, whoever makes it | a `@RecordExtension()` hook of the feature |
| Checks one route's request | the service, where it says "Business logic" |
| Is about who may act | the permissions, or the policy |
| Reacts after a change, outside the transaction | `@OnDomainEvent()` ([background work](background-work.md)) |

The first row is the one people miss: a rule in the service alone doesn't bind an import or a bulk change.

## Limits

- A record has one table and one store. Something that is no record (a counter, a report) is a plain NestJS module.
- What must hold for a parent and all its children together is a check you write: they are saved one at a time.

## Next

- Do it: [your first feature](first-feature.md), then [every option](adding-a-feature.md).
- The contract, file by file, and how to write an add-on: [modules/records](../apps/api/src/modules/records/README.md).
