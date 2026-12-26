# Guided tour

What the app does before you write any code. It assumes the [quickstart](quickstart.md): the app is running, and you are signed in as Noah Fischer, the demo administrator.

The pictures also show two records made with the generator, Customers and Invoices. Your menu has none yet.

## The dashboard

![The dashboard](images/dashboard-light.webp)

The dashboard collects what needs you: the steps to set up the organization, approvals, unread notifications and recent activity. Each card belongs to a module, and goes when you remove that module.

The sidebar is made the same way: each module adds its own entry, and an entry shows only to people with the permission for it.

## People and roles

Open **People & access › Members**: seven people, each with roles.

![The members](images/users-light.webp)

Then **Roles & permissions**:

![The roles, side by side](images/roles-light.webp)

A role is a set of permissions, and an administrator edits it here with no deploy. A permission may be limited: "only their own records", "only their unit's". **Organization structure** has those units.

Try it: sign out, then sign in as Elena Novak, a viewer (the seed printed the password). The menu is shorter, and the API answers 403 to what it hides.

How it works: [identity and access](identity.md).

## The audit log

Back as Noah, open **Security & compliance › Audit log**. Every change is there: who, what, when and from which address.

![The audit log](images/audit-light.webp)

The same menu has the sign-in history, data retention rules and legal holds.

## The inbox

What the app tells a person: an approval that waits, a comment that names them. Each person chooses what also comes by mail or as a push notification.

![The inbox](images/notifications-light.webp)

How it works: [notifications](../apps/api/src/modules/notifications/README.md).

## Settings

**Configuration › General** has the settings of every module. A setting has a default, and a tenant or a person may have their own value.

![The settings](images/settings-light.webp)

## On a phone

The same app: a table becomes a list of cards, and the menu moves to the bottom.

![The dashboard, a list and a record on a phone](images/phone.webp)

## Tenants

Everything you see belongs to one tenant, Demo Company. The first start also made another, Operators, for the people who run the deployment. PostgreSQL itself keeps the two apart.

How it works: [tenancy](tenancy.md).

## The API

Open http://localhost:3000/api. Every route the web app calls is there, with its permissions, parameters and errors. The web app has no private routes.

## Mail

In development nothing is sent. Each mail is a file in `apps/api/.data/mail`: invite a member, then open the newest one.

## What is missing

Your records. The template ships no sample feature, so there is nothing to delete first. [Make one](first-feature.md).
