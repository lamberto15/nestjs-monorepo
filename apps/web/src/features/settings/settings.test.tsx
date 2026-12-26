import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { getI18n } from 'react-i18next';
import { describe, expect, it } from 'vitest';
import { nav, visibleGroups } from '@/nav';
import {
  clientPrincipal,
  principalsHandler,
  userPrincipal,
} from '@/test/principals';
import { peopleHandler, unitsHandler } from '@/test/people';
import { renderComponent } from '@/test/render-component';
import { renderApp } from '@/test/render-app';
import {
  allFeatures,
  // capability:config-bundles begin
  problem,
  // capability:config-bundles end
  server,
  signedInUser,
} from '@/test/server';
import { findToast } from '@/test/toast';
import {
  fromDraft,
  fromRuleDrafts,
  groupOf,
  overrideBody,
  toDraft,
  toRuleDrafts,
} from './settings';
import { useFlag } from './use-flag';

const admin = {
  ...signedInUser,
  can: { 'Setting.read': true, 'Access.manageUsers': true },
};

// A setting as GET /v1/settings describes it
// (apps/api/src/modules/settings/README.md): its type, bounds, and what the
// caller may do (`canEdit`, `canSetMine`).
const setting = (extra: object) => ({
  key: 'x.y',
  label: 'Label',
  description: null,
  flag: false,
  scopes: ['tenant'],
  public: true,
  value: null,
  source: 'default',
  default: null,
  type: 'json',
  schema: {},
  canEdit: true,
  canSetMine: false,
  platform: null,
  canEditPlatform: false,
  ...extra,
});

const GRACE = userPrincipal({
  id: '0199a3f2-0000-7000-8000-000000000101',
  email: 'grace@example.com',
  name: 'Grace Hopper',
});
const BILLING = clientPrincipal({
  id: '0199a3f2-0000-7000-8000-000000000102',
  name: 'Billing sync',
});

// The hint under the scope's picker.
const SCOPE_HINT =
  'A user or an API client: type a part of a name or an address.';

const items = [
  setting({
    key: 'notes.richText',
    label: 'Rich text editor',
    flag: true,
    type: 'boolean',
    scopes: ['tenant', 'unit', 'user'],
    value: false,
    default: false,
    canSetMine: true,
  }),
  setting({
    key: 'notes.publishDelay',
    label: 'Publication delay',
    type: 'string',
    maxLength: 10,
    value: '10s',
    default: '10s',
  }),
  setting({
    key: 'auth.passwordMinLength',
    label: 'Minimum password length',
    public: false,
    type: 'number',
    integer: true,
    min: 12,
    max: 64,
    value: 12,
    default: 12,
  }),
  setting({
    key: 'ui.config',
    label: 'Config blob',
    value: { a: 1 },
    default: { a: 1 },
  }),
  setting({
    key: 'ui.density',
    label: 'Density',
    type: 'enum',
    options: ['compact', 'comfortable'],
    scopes: ['tenant', 'user'],
    value: 'comfortable',
    default: 'comfortable',
    canSetMine: true,
  }),
  setting({
    key: 'ui.locked',
    label: 'Locked policy',
    type: 'boolean',
    value: true,
    default: true,
    canEdit: false,
  }),
];

function api(me: object, list: object[] = items) {
  server.use(
    http.get('/v1/auth/me', () => HttpResponse.json(me)),
    http.get('/v1/settings', () => HttpResponse.json({ items: list })),
    http.get('/v1/settings/:key/overrides', () =>
      HttpResponse.json({ items: [] }),
    ),
    unitsHandler([{ id: 'unit-1', name: 'Editors' }]),
    principalsHandler([GRACE, BILLING]),
  );
}

describe('value types', () => {
  const number = { type: 'number' as const };
  const json = { type: 'json' as const };

  it('turns drafts back into values, refusing what does not parse', () => {
    expect(fromDraft(number, '20')).toEqual({ ok: true, value: 20 });
    expect(fromDraft(number, '')).toEqual({
      ok: false,
      invalid: { reason: 'number' },
    });
    expect(fromDraft(json, '{"a":2}')).toEqual({ ok: true, value: { a: 2 } });
    expect(fromDraft(json, '{')).toEqual({
      ok: false,
      invalid: { reason: 'json' },
    });
    expect(fromDraft({ type: 'boolean' }, true)).toEqual({
      ok: true,
      value: true,
    });
    expect(toDraft(number, 5)).toBe('5');
    expect(groupOf('notes.publishDelay')).toBe('notes');
  });

  it('checks what the setting declares: bounds, whole numbers, options, length', () => {
    const length = { type: 'number' as const, integer: true, min: 12, max: 64 };
    expect(fromDraft(length, '11')).toEqual({
      ok: false,
      invalid: { reason: 'min', limit: 12 },
    });
    expect(fromDraft(length, '65')).toEqual({
      ok: false,
      invalid: { reason: 'max', limit: 64 },
    });
    expect(fromDraft(length, '12.5')).toEqual({
      ok: false,
      invalid: { reason: 'integer' },
    });
    expect(fromDraft(length, '20')).toEqual({ ok: true, value: 20 });
    // An enum's options keep their type: a number stays a number.
    const level = { type: 'enum' as const, options: ['low', 2] };
    expect(fromDraft(level, '2')).toEqual({ ok: true, value: 2 });
    expect(fromDraft(level, 'low')).toEqual({ ok: true, value: 'low' });
    expect(fromDraft(level, 'high')).toEqual({
      ok: false,
      invalid: { reason: 'enum' },
    });
    expect(toDraft(level, 2)).toBe('2');
    expect(fromDraft({ type: 'string', maxLength: 3 }, 'abcd')).toEqual({
      ok: false,
      invalid: { reason: 'maxLength', limit: 3 },
    });
  });

  it('builds the body per scope', () => {
    expect(
      overrideBody({ scope: 'tenant', scopeId: 'ignored', value: 1 }),
    ).toEqual({
      scope: 'tenant',
      value: 1,
    });
    expect(overrideBody({ scope: 'unit', scopeId: 't', value: true })).toEqual({
      scope: 'unit',
      scopeId: 't',
      value: true,
    });
    expect(overrideBody({ scope: 'tenant', scopeId: '', rollout: 20 })).toEqual(
      {
        scope: 'tenant',
        rollout: 20,
      },
    );
  });
});

describe('gating', () => {
  it('has no menu entry without the permission, one with it', () => {
    const names = (can: Record<string, boolean>) =>
      visibleGroups(nav, undefined, can).flatMap((g) =>
        g.items.map((i) => i.to),
      );
    expect(names({})).not.toContain('/settings');
    expect(names({ 'Setting.read': true })).toContain('/settings');
  });

  it('sends a user without the permission away from the route', async () => {
    api(signedInUser);
    const { router } = await renderApp('/settings');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });
});

describe('my preferences', () => {
  it('lists only the settings one may set for oneself, and saves, then resets', async () => {
    api(signedInUser);
    let saved: unknown;
    let deleted = false;
    server.use(
      http.put('/v1/settings/:key/mine', async ({ request, params }) => {
        saved = { key: params.key, body: await request.json() };
        return HttpResponse.json({
          ...items[0],
          value: true,
          source: 'user',
        });
      }),
      http.delete('/v1/settings/:key/mine', () => {
        deleted = true;
        return HttpResponse.json(items[0]);
      }),
    );
    const user = userEvent.setup();
    await renderApp('/account/preferences');
    const toggle = await screen.findByRole('switch', {
      name: 'Rich text editor',
    });
    expect(screen.queryByText('Publication delay')).not.toBeInTheDocument();
    // An enum is a select of its options.
    expect(screen.getByRole('combobox', { name: 'Density' })).toBeVisible();
    await user.click(toggle);
    await user.click(
      within(
        screen
          .getByRole('switch', { name: 'Rich text editor' })
          .closest('form')!,
      ).getByRole('button', { name: 'Save' }),
    );
    await waitFor(() =>
      expect(saved).toEqual({ key: 'notes.richText', body: { value: true } }),
    );
    await user.click(
      await screen.findByRole('button', { name: 'Reset to default' }),
    );
    await waitFor(() => expect(deleted).toBe(true));
  });

  it('leaves the dashboard layout to the dashboard', async () => {
    api(signedInUser, [
      ...items,
      setting({
        key: 'dashboard.layout',
        label: 'Dashboard layout',
        canSetMine: true,
      }),
    ]);
    await renderApp('/account/preferences');
    expect(await screen.findByText('Density')).toBeVisible();
    expect(screen.queryByText('Dashboard layout')).not.toBeInTheDocument();
  });
});

async function open(name: string) {
  const user = userEvent.setup();
  await renderApp('/settings');
  await user.click(await screen.findByRole('button', { name: `Edit ${name}` }));
  return { user, dialog: await screen.findByRole('dialog') };
}

describe('a value input is described', () => {
  // A setting's bounds and the reason a draft is refused are the input's
  // accessible description (aria-describedby), as for lib/form.tsx's fields.
  const pageSize = setting({
    key: 'ui.pageSize',
    label: 'Page size',
    type: 'number',
    integer: true,
    min: 5,
    max: 50,
    value: 10,
    default: 10,
    scopes: ['tenant', 'user'],
    canSetMine: true,
  });

  it('by its bounds, then by why a preference is refused', async () => {
    api(signedInUser, [pageSize]);
    const user = userEvent.setup();
    await renderApp('/account/preferences');
    const input = await screen.findByRole('spinbutton', { name: 'Page size' });
    expect(input).toHaveAccessibleDescription('From 5 to 50.');
    await user.clear(input);
    await user.type(input, '99');
    expect(input).toBeInvalid();
    expect(input).toHaveAccessibleDescription('Enter 50 or less.');
  });

  it('by the bounds an operator sets for all tenants', async () => {
    api(admin, [{ ...pageSize, canEditPlatform: true }]);
    const user = userEvent.setup();
    await renderApp('/settings');
    await user.click(
      await screen.findByRole('button', { name: 'Edit Page size' }),
    );
    const dialog = await screen.findByRole('dialog');
    const platform = within(
      within(dialog).getByRole('region', { name: 'All tenants' }),
    );
    expect(
      platform.getByRole('spinbutton', { name: /Value/ }),
    ).toHaveAccessibleDescription('From 5 to 50.');
  });

  it('by its length limit', async () => {
    api(admin);
    const delay = await open('Publication delay');
    expect(
      within(delay.dialog).getByLabelText('Value'),
    ).toHaveAccessibleDescription('At most 10 characters.');
  });
});

describe('admin settings', () => {
  it('groups by prefix, searches, and offers editing only where canEdit', async () => {
    api(admin);
    const user = userEvent.setup();
    await renderApp('/settings');
    expect(await screen.findByText('Sign-in policy')).toBeVisible();
    // Hidden from members: said by `public`, not by the `auth.` prefix.
    expect(screen.getByText('Managers only')).toBeVisible();
    // The API says who may set it: no edit button where canEdit is false.
    expect(
      screen.queryByRole('button', { name: 'Edit Locked policy' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Read-only')).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Edit Minimum password length' }),
    ).toBeVisible();
    await user.type(screen.getByRole('searchbox'), 'delay');
    expect(screen.queryByText('Rich text editor')).not.toBeInTheDocument();
    expect(screen.getByText('Publication delay')).toBeVisible();
  });

  it('shows a missing value in words, the layout as a summary and groups by name', async () => {
    api(admin, [
      setting({ key: 'quotas.maxMembers', label: 'Members', type: 'number' }),
      setting({ key: 'branding.mailFromName', label: 'Mail sender' }),
      setting({
        key: 'dashboard.layout',
        label: 'Dashboard layout',
        value: { order: ['a', 'b', 'c'], hidden: ['d'] },
      }),
    ]);
    await renderApp('/settings');
    expect(await screen.findByText('Quotas')).toBeVisible();
    expect(screen.getAllByText('No limit')).toHaveLength(2);
    expect(screen.getAllByText('Not set')).toHaveLength(3);
    expect(
      screen.getByText('Custom layout: 3 cards ordered, 1 hidden'),
    ).toBeVisible();
    expect(screen.queryByText('null')).not.toBeInTheDocument();
  });

  it("names a feature's group from its own texts, else by its prefix", async () => {
    api(admin, [
      setting({ key: 'phoneNumbers.blocked', label: 'Blocked' }),
      setting({ key: 'faxNumbers.blocked', label: 'Fax blocked' }),
    ]);
    await renderApp('/settings');
    expect(await screen.findByText('phoneNumbers')).toBeVisible();
    // What a project's locales/en/phone-numbers.json has, read by the next render.
    getI18n().addResourceBundle('en', 'phone-numbers', {
      settingsGroup: 'Phone numbers',
    });
    await userEvent.type(screen.getByRole('searchbox'), 'blocked');
    expect(await screen.findByText('Phone numbers')).toBeVisible();
    expect(screen.getByText('faxNumbers')).toBeVisible();
  });

  it('renders the input of each value type', async () => {
    api(admin);
    const flag = await open('Rich text editor');
    expect(within(flag.dialog).getByRole('switch')).toBeVisible();
  });

  it('renders a number with its declared bounds, and refuses one outside them', async () => {
    api(admin);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Minimum password length');
    const input = within(dialog).getByLabelText('Value');
    expect(input).toHaveAttribute('type', 'number');
    expect(input).toHaveAttribute('min', '12');
    expect(input).toHaveAttribute('max', '64');
    expect(input).toHaveAttribute('step', '1');
    expect(within(dialog).getByText('From 12 to 64.')).toBeVisible();
    expect(input).toHaveAccessibleDescription('From 12 to 64.');
    await user.clear(input);
    await user.type(input, '8');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Enter 12 or more.')).toBeVisible();
    // Hidden from members (`public: false`): the dialog says so.
    expect(
      within(dialog).getByText(
        'Only people who manage settings see this setting.',
      ),
    ).toBeVisible();
    expect(body).toBeUndefined();
  });

  it('renders an enum as a select of its options', async () => {
    api(admin);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Density');
    await user.click(within(dialog).getByRole('combobox', { name: 'Value' }));
    await user.click(await screen.findByRole('option', { name: 'compact' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(body).toEqual({ scope: 'tenant', value: 'compact' }),
    );
    await findToast('Saved.');
  });

  it('renders JSON as a textarea', async () => {
    api(admin);
    const json = await open('Config blob');
    expect(within(json.dialog).getByLabelText('Value').tagName).toBe(
      'TEXTAREA',
    );
  });

  it('saves a string at the tenant scope', async () => {
    api(admin);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Publication delay');
    const input = within(dialog).getByLabelText('Value');
    await user.clear(input);
    await user.type(input, '5m');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(body).toEqual({ scope: 'tenant', value: '5m' }));
  });

  it('saves no secret nobody typed: the stored one is not shown', async () => {
    api(admin, [
      setting({
        key: 'mail.token',
        label: 'Mail token',
        type: 'string',
        secret: true,
        source: 'tenant',
        canEditPlatform: true,
      }),
    ]);
    const saved: unknown[] = [];
    const save = async ({ request }: { request: Request }) => {
      saved.push(await request.json());
      return HttpResponse.json({});
    };
    server.use(
      http.get('/v1/settings/:key/overrides', () =>
        HttpResponse.json({
          items: [
            {
              key: 'mail.token',
              scope: 'tenant',
              scopeId: null,
              value: null,
              rollout: null,
              rules: [],
              updatedBy: 'x',
              updatedAt: '2026-10-17T00:00:00.000Z',
            },
          ],
        }),
      ),
      http.put('/v1/settings/:key', save),
      http.put('/v1/settings/:key/platform', save),
    );
    const { user, dialog } = await open('Mail token');
    // The table's cell, then the stored value in the dialog.
    expect(await within(dialog).findByText('Set (not shown)')).toBeVisible();
    expect(screen.getAllByText('Set (not shown)')).toHaveLength(2);
    const button = (name: string) =>
      within(dialog).getByRole('button', { name });
    await user.click(button('Save'));
    await user.click(button('Save for all tenants'));
    expect(await within(dialog).findAllByText('Enter a value.')).toHaveLength(
      2,
    );
    expect(saved).toEqual([]);
    // The input for all tenants, then the tenant's own.
    const inputs = within(dialog).getAllByLabelText('Value');
    expect(inputs.map((input) => input.getAttribute('type'))).toEqual([
      'password',
      'password',
    ]);
    await user.type(inputs[1]!, 's3cret');
    await user.click(button('Save'));
    await waitFor(() =>
      expect(saved).toEqual([{ scope: 'tenant', value: 's3cret' }]),
    );
  });

  it('searches members, never the principals, for whoever only manages settings', async () => {
    const settingsOnly = {
      ...signedInUser,
      can: { 'Setting.read': true },
    };
    api(settingsOnly);
    const refused: string[] = [];
    server.use(
      http.get('/v1/access/principals', () => {
        refused.push('/v1/access/principals');
        return HttpResponse.json(
          { status: 403, code: 'forbidden' },
          { status: 403 },
        );
      }),
      http.get('/v1/access/organizational-units', () => {
        refused.push('/v1/access/organizational-units');
        return HttpResponse.json(
          { status: 403, code: 'forbidden' },
          { status: 403 },
        );
      }),
      peopleHandler([{ id: GRACE.id, name: 'Grace Hopper' }]),
    );
    const { user, dialog } = await open('Rich text editor');
    await user.click(within(dialog).getByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: 'User' }));
    const picker = await within(dialog).findByRole('combobox', {
      name: 'User',
    });
    expect(picker).toHaveAccessibleDescription(SCOPE_HINT);
    await user.click(picker);
    expect(
      await screen.findByRole('option', { name: /Grace Hopper/ }),
    ).toBeVisible();
    expect(refused).toEqual([]);
  });

  it('saves a flag for a unit', async () => {
    api(admin);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Rich text editor');
    await user.click(within(dialog).getByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: 'Unit' }));
    await user.click(
      await within(dialog).findByRole('combobox', { name: 'Unit' }),
    );
    await user.click(await screen.findByRole('option', { name: 'Editors' }));
    await user.click(within(dialog).getByRole('switch'));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(body).toEqual({ scope: 'unit', scopeId: 'unit-1', value: true }),
    );
  });

  it('saves a rollout with no value', async () => {
    api(admin);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Rich text editor');
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Applies as' }),
    );
    await user.click(
      await screen.findByRole('option', {
        name: 'A gradual rollout (a share of users)',
      }),
    );
    const percent = within(dialog).getByRole('spinbutton');
    await user.clear(percent);
    await user.type(percent, '20');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(body).toEqual({ scope: 'tenant', rollout: 20 }));
  });

  it('clears an override with its scope in the query', async () => {
    api(admin);
    let url = '';
    server.use(
      http.get('/v1/settings/:key/overrides', () =>
        HttpResponse.json({
          items: [
            {
              key: 'notes.richText',
              scope: 'unit',
              scopeId: 'unit-1',
              value: true,
              rollout: null,
              rules: [],
              updatedBy: 'x',
              updatedAt: '2026-10-17T00:00:00.000Z',
            },
          ],
        }),
      ),
      http.delete('/v1/settings/:key', ({ request }) => {
        url = new URL(request.url).search;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user, dialog } = await open('Rich text editor');
    await user.click(
      await within(dialog).findByRole('button', { name: 'Clear' }),
    );
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Clear',
      }),
    );
    await waitFor(() => expect(url).toBe('?scope=unit&scopeId=unit-1'));
  });

  it('saves a flag for an API client found by searching the principals', async () => {
    api(admin);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Rich text editor');
    await user.click(within(dialog).getByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: 'User' }));
    const picker = await within(dialog).findByRole('combobox', {
      name: 'User',
    });
    expect(picker).toHaveAccessibleDescription(SCOPE_HINT);
    await user.click(picker);
    // Dice UI takes the text a frame later: typed at once, not key by key.
    fireEvent.change(picker, { target: { value: 'bill' } });
    await user.click(
      await screen.findByRole('option', { name: /Billing sync/ }),
    );
    expect(
      screen.queryByRole('option', { name: /Grace Hopper/ }),
    ).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('switch'));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(body).toEqual({
        scope: 'user',
        scopeId: BILLING.key,
        value: true,
      }),
    );
  });

  it('refuses a user scope with nobody picked', async () => {
    api(admin);
    const { user, dialog } = await open('Rich text editor');
    await user.click(within(dialog).getByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: 'User' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Choose a user or an API client.',
    );
  });

  it("names a stored value's user and unit from the lookups", async () => {
    api(admin);
    const UNIT = '0199a3f2-0000-7000-8000-0000000000b1';
    server.use(
      peopleHandler([{ id: GRACE.id, name: 'Grace Hopper' }]),
      unitsHandler([{ id: UNIT, name: 'Night shift' }]),
      http.get('/v1/settings/:key/overrides', () =>
        HttpResponse.json({
          items: [
            {
              key: 'notes.richText',
              scope: 'user',
              scopeId: GRACE.key,
              value: true,
              rollout: null,
              rules: [],
              updatedBy: 'x',
              updatedAt: '2026-10-17T00:00:00.000Z',
            },
            {
              key: 'notes.richText',
              scope: 'unit',
              scopeId: UNIT,
              value: false,
              rollout: null,
              rules: [],
              updatedBy: 'x',
              updatedAt: '2026-10-17T00:00:00.000Z',
            },
          ],
        }),
      ),
    );
    const { dialog } = await open('Rich text editor');
    expect(await within(dialog).findByText(/User: Grace Hopper/)).toBeVisible();
    expect(await within(dialog).findByText(/Unit: Night shift/)).toBeVisible();
  });
});

function Flag({ name }: { name: string }) {
  const { enabled, pending } = useFlag(name);
  return <p>{pending ? 'pending' : enabled ? 'enabled' : 'disabled'}</p>;
}

describe('useFlag', () => {
  it('is pending, then says whether the flag is on', async () => {
    api(admin, [setting({ key: 'f.on', type: 'boolean', value: true })]);
    await renderComponent(<Flag name="f.on" />);
    expect(screen.getByText('pending')).toBeVisible();
    expect(await screen.findByText('enabled')).toBeVisible();
  });

  it('is off for a flag that is off, one that is unknown, and a failing read', async () => {
    api(admin, [setting({ key: 'f.off', type: 'boolean', value: false })]);
    const off = await renderComponent(<Flag name="f.off" />);
    expect(await screen.findByText('disabled')).toBeVisible();
    off.unmount();
    const unknown = await renderComponent(<Flag name="f.none" />);
    expect(await screen.findByText('disabled')).toBeVisible();
    unknown.unmount();
    server.use(
      http.get('/v1/settings', () =>
        HttpResponse.json({ status: 500 }, { status: 500 }),
      ),
    );
    await renderComponent(<Flag name="f.on" />);
    expect(await screen.findByText('disabled')).toBeVisible();
  });
});

describe('platform values', () => {
  const platformFlag = (extra: object) =>
    setting({
      key: 'ui.platform',
      label: 'Platform flag',
      flag: true,
      type: 'boolean',
      value: false,
      default: false,
      ...extra,
    });

  it('names the platform source and marks an enforced value', async () => {
    api(admin, [
      platformFlag({
        source: 'platform',
        value: true,
        platform: { value: true, enforced: true, rollout: null, rules: [] },
      }),
    ]);
    await renderApp('/settings');
    expect(await screen.findByText('All tenants')).toBeVisible();
    expect(screen.getByText('Enforced')).toBeVisible();
  });

  it('lets an operator set a platform value as a kill switch', async () => {
    api(admin, [platformFlag({ canEditPlatform: true })]);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key/platform', async ({ request, params }) => {
        body = { key: params.key, body: await request.json() };
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Platform flag');
    const section = within(
      within(dialog).getByRole('region', { name: 'All tenants' }),
    );
    expect(section.getByText('Nothing is set for all tenants.')).toBeVisible();
    await user.click(section.getByRole('switch', { name: /Value/ }));
    await user.click(
      section.getByRole('switch', { name: 'Enforced (kill switch)' }),
    );
    await user.click(
      section.getByRole('button', { name: 'Save for all tenants' }),
    );
    await waitFor(() =>
      expect(body).toEqual({
        key: 'ui.platform',
        body: { value: true, enforced: true },
      }),
    );
    await findToast('Saved for all tenants.');
  });

  it('confirms maintenance for all tenants before sending the platform write', async () => {
    api(admin, [
      setting({
        key: 'platform.mode',
        label: 'Deployment mode',
        flag: false,
        type: 'enum',
        options: ['normal', 'read-only', 'maintenance'],
        value: 'normal',
        default: 'normal',
        canEditPlatform: true,
      }),
    ]);
    let saves = 0;
    server.use(
      http.put('/v1/settings/:key/platform', () => {
        saves += 1;
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Deployment mode');
    const platform = within(dialog).getByRole('region', {
      name: 'All tenants',
    });
    await user.click(within(platform).getByRole('combobox', { name: /Value/ }));
    await user.click(
      await screen.findByRole('option', { name: 'maintenance' }),
    );
    await user.click(
      within(platform).getByRole('button', { name: 'Save for all tenants' }),
    );
    const confirmation = await screen.findByRole('alertdialog');
    expect(
      within(confirmation).getByText(/every tenant, including your session/),
    ).toBeVisible();
    expect(saves).toBe(0);
    await user.click(
      within(confirmation).getByRole('button', { name: 'Cancel' }),
    );
    expect(saves).toBe(0);
    await user.click(
      within(platform).getByRole('button', { name: 'Save for all tenants' }),
    );
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Apply to all tenants',
      }),
    );
    await waitFor(() => expect(saves).toBe(1));
  });

  it('confirms read-only mode but saves normal mode without confirmation', async () => {
    api(admin, [
      setting({
        key: 'platform.mode',
        label: 'Deployment mode',
        type: 'enum',
        options: ['normal', 'read-only', 'maintenance'],
        value: 'normal',
        default: 'normal',
        canEditPlatform: true,
      }),
    ]);
    const writes: unknown[] = [];
    server.use(
      http.put('/v1/settings/:key/platform', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Deployment mode');
    const platform = within(dialog).getByRole('region', {
      name: 'All tenants',
    });
    await user.click(within(platform).getByRole('combobox', { name: /Value/ }));
    await user.click(await screen.findByRole('option', { name: 'read-only' }));
    await user.click(
      within(platform).getByRole('button', { name: 'Save for all tenants' }),
    );
    expect(writes).toHaveLength(0);
    const confirmation = await screen.findByRole('alertdialog');
    expect(
      within(confirmation).getByText(/blocks writes in every tenant/),
    ).toBeVisible();
    await user.click(
      within(confirmation).getByRole('button', {
        name: 'Apply to all tenants',
      }),
    );
    await waitFor(() =>
      expect(writes).toEqual([{ value: 'read-only', enforced: false }]),
    );
  });

  describe('the deployment mode', () => {
    const mode = (extra: object = {}) =>
      setting({
        key: 'platform.mode',
        label: 'Deployment mode',
        type: 'enum',
        options: ['normal', 'read-only', 'maintenance'],
        value: 'normal',
        default: 'normal',
        canEditPlatform: true,
        ...extra,
      });
    // Only GET /v1/features serves the mode: the tab that changed it must
    // read it again, or it keeps writes enabled (or the banner) until an
    // input at least a minute after the last answer.
    const countFeatureReads = () => {
      const reads = { count: 0 };
      server.use(
        http.get('/v1/features', () => {
          reads.count += 1;
          return HttpResponse.json(allFeatures);
        }),
        http.put('/v1/settings/:key/platform', () => HttpResponse.json({})),
        http.delete(
          '/v1/settings/:key/platform',
          () => new HttpResponse(null, { status: 204 }),
        ),
      );
      return reads;
    };

    // The mode set for all tenants to read-only, to change or to remove.
    const readOnly = () =>
      mode({
        value: 'read-only',
        source: 'platform',
        platform: {
          value: 'read-only',
          enforced: false,
          rollout: null,
          rules: [],
        },
      });
    // Serves `item`, counts the reads of the mode and opens the dialog on its
    // "All tenants" section. `pick` chooses a value, `save` is the button,
    // `confirm` answers the alert dialog by the button's name.
    const openAllTenants = async (label: string, item: object) => {
      api(admin, [item]);
      const reads = countFeatureReads();
      const { user, dialog } = await open(label);
      const platform = within(
        within(dialog).getByRole('region', { name: 'All tenants' }),
      );
      return {
        reads,
        user,
        platform,
        pick: async (option: string) => {
          await user.click(platform.getByRole('combobox', { name: /Value/ }));
          await user.click(await screen.findByRole('option', { name: option }));
        },
        save: () =>
          user.click(
            platform.getByRole('button', { name: 'Save for all tenants' }),
          ),
        confirm: async (name: string) =>
          user.click(
            within(await screen.findByRole('alertdialog')).getByRole('button', {
              name,
            }),
          ),
      };
    };

    it('is read again after a confirmed change', async () => {
      const { reads, pick, save, confirm } = await openAllTenants(
        'Deployment mode',
        mode(),
      );
      await pick('read-only');
      await save();
      const before = reads.count;
      await confirm('Apply to all tenants');
      await findToast('Saved for all tenants.');
      expect(reads.count).toBeGreaterThan(before);
    });

    it('is read again after a change that needs no confirmation', async () => {
      const { reads, pick, save } = await openAllTenants(
        'Deployment mode',
        readOnly(),
      );
      await pick('normal');
      const before = reads.count;
      await save();
      await findToast('Saved for all tenants.');
      expect(reads.count).toBeGreaterThan(before);
    });

    it('is read again after the value is removed', async () => {
      const { reads, user, platform, confirm } = await openAllTenants(
        'Deployment mode',
        readOnly(),
      );
      await user.click(platform.getByRole('button', { name: 'Remove' }));
      const before = reads.count;
      await confirm('Remove');
      await findToast('Removed for all tenants.');
      expect(reads.count).toBeGreaterThan(before);
    });

    it('is not asked for by any other platform setting', async () => {
      const { reads, user, platform, save } = await openAllTenants(
        'Platform flag',
        platformFlag({ canEditPlatform: true }),
      );
      await user.click(platform.getByRole('switch', { name: /Value/ }));
      const before = reads.count;
      await save();
      await findToast('Saved for all tenants.');
      expect(reads.count).toBe(before);
    });
  });

  it('lets an operator roll a flag out to a share of principals', async () => {
    api(admin, [platformFlag({ canEditPlatform: true })]);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key/platform', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Platform flag');
    const section = within(
      within(dialog).getByRole('region', { name: 'All tenants' }),
    );
    await user.click(section.getByRole('combobox', { name: 'Applies as' }));
    await user.click(
      await screen.findByRole('option', {
        name: 'A gradual rollout (a share of users)',
      }),
    );
    const input = section.getByLabelText('Share of principals', {
      selector: 'input',
    });
    await user.clear(input);
    await user.type(input, '25');
    await user.click(
      section.getByRole('button', { name: 'Save for all tenants' }),
    );
    await waitFor(() => expect(body).toEqual({ rollout: 25 }));
  });

  it('shows a stored platform rollout', async () => {
    api(admin, [
      platformFlag({
        platform: { value: null, enforced: false, rollout: 40, rules: [] },
      }),
    ]);
    const { dialog } = await open('Platform flag');
    expect(within(dialog).getByText('Rollout 40%')).toBeVisible();
  });

  it('lets an operator remove it', async () => {
    api(admin, [
      platformFlag({
        canEditPlatform: true,
        platform: { value: true, enforced: false, rollout: null, rules: [] },
      }),
    ]);
    let removed = '';
    server.use(
      http.delete('/v1/settings/:key/platform', ({ params }) => {
        removed = String(params.key);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user, dialog } = await open('Platform flag');
    const section = within(
      within(dialog).getByRole('region', { name: 'All tenants' }),
    );
    expect(section.getByText('Default for tenants')).toBeVisible();
    await user.click(section.getByRole('button', { name: 'Remove' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove',
      }),
    );
    await waitFor(() => expect(removed).toBe('ui.platform'));
    await findToast('Removed for all tenants.');
  });

  it('shows a non-operator the value, without the controls', async () => {
    api(admin, [
      platformFlag({
        platform: { value: true, enforced: false, rollout: null, rules: [] },
      }),
    ]);
    const { dialog } = await open('Platform flag');
    const section = within(
      within(dialog).getByRole('region', { name: 'All tenants' }),
    );
    expect(section.getByText('Default for tenants')).toBeVisible();
    expect(
      section.queryByRole('button', { name: 'Save for all tenants' }),
    ).not.toBeInTheDocument();
    expect(
      section.queryByRole('button', { name: 'Remove' }),
    ).not.toBeInTheDocument();
  });

  it("tells a non-operator who sets a flag for all tenants; a setting's section stays away", async () => {
    api(admin, [platformFlag({})]);
    const { dialog } = await open('Platform flag');
    const section = within(
      within(dialog).getByRole('region', { name: 'All tenants' }),
    );
    expect(section.getByText(/Only the deployment's operators/)).toBeVisible();
    expect(section.getByText('Nothing is set for all tenants.')).toBeVisible();
    expect(
      section.queryByRole('button', { name: 'Save for all tenants' }),
    ).not.toBeInTheDocument();
  });

  it('shows no platform section on a setting when none is set and none may be', async () => {
    api(admin);
    const { dialog } = await open('Publication delay');
    expect(
      within(dialog).queryByRole('region', { name: 'All tenants' }),
    ).not.toBeInTheDocument();
  });

  it('lists the feature flags alone in their tab', async () => {
    api(admin);
    const user = userEvent.setup();
    await renderApp('/settings');
    expect(await screen.findByText('Publication delay')).toBeVisible();
    await user.click(screen.getByRole('tab', { name: 'Feature flags' }));
    expect(screen.getByText('Rich text editor')).toBeVisible();
    expect(screen.queryByText('Publication delay')).not.toBeInTheDocument();
    expect(screen.getByText(/roll it out gradually/)).toBeVisible();
    await user.click(screen.getByRole('tab', { name: 'All settings' }));
    expect(screen.getByText('Publication delay')).toBeVisible();
  });
});

describe('targeting rules', () => {
  const flag = setting({
    key: 'ui.beta',
    label: 'Beta flag',
    flag: true,
    type: 'boolean',
    scopes: ['tenant', 'unit', 'user'],
    value: false,
    default: false,
    canEditPlatform: true,
  });
  const stored = (extra: object) => ({
    key: 'ui.beta',
    scope: 'tenant',
    scopeId: '',
    value: null,
    rollout: null,
    rules: [],
    updatedBy: 'x',
    updatedAt: '2026-10-17T00:00:00.000Z',
    ...extra,
  });
  const domainRule = {
    conditions: [{ key: 'emailDomain', params: { domains: ['acme.com'] } }],
    outcome: { value: true },
  };

  it('turns rules into drafts and back', () => {
    const rules = [
      domainRule,
      {
        conditions: [
          { key: 'principalKind', params: { kinds: ['client'] } },
          { key: 'tenantOperator', params: { operator: false } },
        ],
        outcome: { rollout: 25 },
      },
    ];
    const drafts = toRuleDrafts(rules as never);
    expect(drafts[1]).toEqual({
      conditions: [
        { key: 'principalKind', values: ['client'] },
        { key: 'tenantOperator', values: ['false'] },
      ],
      outcome: 'rollout',
      percent: '25',
    });
    expect(fromRuleDrafts(drafts)).toEqual({ ok: true, rules });
  });

  it('refuses a condition without a value and a percentage out of range', () => {
    const base = toRuleDrafts([domainRule] as never);
    expect(
      fromRuleDrafts([
        { ...base[0]!, conditions: [{ key: 'locale', values: [] }] },
      ]),
    ).toEqual({ ok: false, reason: 'values' });
    expect(
      fromRuleDrafts([{ ...base[0]!, outcome: 'rollout', percent: '101' }]),
    ).toEqual({ ok: false, reason: 'rollout' });
  });

  it('adds a rule for an email domain and saves it beside the stored value', async () => {
    api(admin, [flag]);
    let body: unknown;
    server.use(
      http.get('/v1/settings/:key/overrides', () =>
        HttpResponse.json({ items: [stored({ value: true })] }),
      ),
      http.put('/v1/settings/:key', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Beta flag');
    const section = within(
      await within(dialog).findByRole('region', { name: 'Targeting rules' }),
    );
    await user.click(section.getByRole('button', { name: 'Add a rule' }));
    await user.click(
      section.getByRole('combobox', { name: 'Condition (1.1)' }),
    );
    await user.click(
      await screen.findByRole('option', { name: 'Email domain is' }),
    );
    await user.type(
      section.getByRole('textbox', { name: 'Email domain is (1.1)' }),
      'acme.com,',
    );
    await user.click(section.getByRole('button', { name: 'Save rules' }));
    await waitFor(() =>
      expect(body).toEqual({
        scope: 'tenant',
        value: true,
        rules: [domainRule],
      }),
    );
  });

  it('refuses a rule whose condition has no value, without a request', async () => {
    api(admin, [flag]);
    const { user, dialog } = await open('Beta flag');
    const section = within(
      await within(dialog).findByRole('region', { name: 'Targeting rules' }),
    );
    await user.click(section.getByRole('button', { name: 'Add a rule' }));
    await user.click(
      section.getByRole('combobox', { name: 'Condition (1.1)' }),
    );
    await user.click(
      await screen.findByRole('option', { name: 'Language is' }),
    );
    await user.click(section.getByRole('button', { name: 'Save rules' }));
    expect(
      await within(dialog).findByText('Every condition needs a value.'),
    ).toBeVisible();
  });

  it('shows stored rules, reorders and removes them, and clears a rules-only override', async () => {
    api(admin, [flag]);
    const calls: string[] = [];
    server.use(
      http.get('/v1/settings/:key/overrides', () =>
        HttpResponse.json({
          items: [
            stored({
              rules: [
                domainRule,
                {
                  conditions: [
                    { key: 'principalKind', params: { kinds: ['client'] } },
                  ],
                  outcome: { value: false },
                },
              ],
            }),
          ],
        }),
      ),
      http.delete('/v1/settings/:key', ({ request }) => {
        calls.push(`DELETE ${new URL(request.url).search}`);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user, dialog } = await open('Beta flag');
    const section = within(
      await within(dialog).findByRole('region', { name: 'Targeting rules' }),
    );
    expect(section.getByRole('listitem', { name: 'Rule 2' })).toBeVisible();
    await user.click(section.getByRole('button', { name: 'Move rule 2 up' }));
    await user.click(section.getByRole('button', { name: 'Remove rule 1' }));
    await user.click(section.getByRole('button', { name: 'Remove rule 1' }));
    await user.click(section.getByRole('button', { name: 'Save rules' }));
    // No rules left and no value of its own: the override goes.
    await waitFor(() => expect(calls).toEqual(['DELETE ?scope=tenant']));
  });

  it('lets an operator edit rules for all tenants, without the role condition', async () => {
    api(admin, [flag]);
    let body: unknown;
    server.use(
      http.put('/v1/settings/:key/platform', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    const { user, dialog } = await open('Beta flag');
    const section = within(
      within(dialog).getByRole('region', {
        name: 'Targeting rules for all tenants',
      }),
    );
    await user.click(section.getByRole('button', { name: 'Add a rule' }));
    await user.click(
      section.getByRole('combobox', { name: 'Condition (1.1)' }),
    );
    expect(
      screen.queryByRole('option', { name: 'Has the role' }),
    ).not.toBeInTheDocument();
    await user.click(
      await screen.findByRole('option', { name: 'Operator tenant' }),
    );
    await user.click(section.getByRole('button', { name: 'Save rules' }));
    await waitFor(() =>
      expect(body).toEqual({
        rules: [
          {
            conditions: [{ key: 'tenantOperator', params: { operator: true } }],
            outcome: { value: true },
          },
        ],
      }),
    );
  });
});

// capability:config-bundles begin
describe('promoting configuration', () => {
  const bundle = {
    format: 'config-bundle',
    version: 1,
    exportedAt: '2026-10-28T10:00:00.000Z',
    checksum: `sha256:${'a'.repeat(64)}`,
    contents: { settings: [], roles: [] },
  };

  it('needs ConfigBundle.export too', async () => {
    api(admin);
    await renderApp('/settings');
    await screen.findByText('Rich text editor');
    expect(screen.queryByText('Promote configuration')).toBeNull();
  });

  it('says a file over the size the API takes is too large', async () => {
    api({ ...admin, can: { ...admin.can, 'ConfigBundle.export': true } });
    server.use(
      http.post('/v1/config-bundles/preview', () =>
        problem(413, 'payload_too_large', { detail: 'Payload Too Large' }),
      ),
    );
    await renderApp('/settings');
    const file = new File([JSON.stringify(bundle)], 'config-bundle.json', {
      type: 'application/json',
    });
    await userEvent.upload(await screen.findByLabelText('Load a bundle'), file);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This file is too large: the API takes no bundle of this size.',
    );
  });

  it('previews a loaded bundle, then applies it with the preview version', async () => {
    const applied: unknown[] = [];
    api({ ...admin, can: { ...admin.can, 'ConfigBundle.export': true } });
    server.use(
      http.post('/v1/config-bundles/preview', () =>
        HttpResponse.json({
          valid: true,
          errors: [],
          warnings: [{ ref: 'Editors', message: 'Check the unit.' }],
          changes: [
            { section: 'roles', ref: 'Editors', action: 'create' },
            { section: 'settings', ref: 'x.y', action: 'unchanged' },
          ],
          targetVersion: `sha256:${'b'.repeat(64)}`,
        }),
      ),
      http.post('/v1/config-bundles/apply', async ({ request }) => {
        applied.push(await request.json());
        return HttpResponse.json({ created: 1, updated: 0, unchanged: 1 });
      }),
    );
    await renderApp('/settings');
    const file = new File([JSON.stringify(bundle)], 'config-bundle.json', {
      type: 'application/json',
    });
    await userEvent.upload(await screen.findByLabelText('Load a bundle'), file);
    expect(await screen.findByText('Editors')).toBeInTheDocument();
    expect(screen.getByText('Check the unit.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(applied).toEqual([
        { bundle, targetVersion: `sha256:${'b'.repeat(64)}` },
      ]),
    );
    expect(
      await findToast('Applied: 1 created, 0 updated, 1 unchanged.'),
    ).toBeVisible();
  });
});
// capability:config-bundles end
