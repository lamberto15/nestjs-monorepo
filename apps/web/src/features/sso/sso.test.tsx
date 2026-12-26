import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { nav, visibleGroups } from '@/nav';
import { renderApp } from '@/test/render-app';
import { problem, server } from '@/test/server';
import { findToast } from '@/test/toast';
import {
  MEMBER_ID,
  ROLE_ID,
  oauth2,
  oidc,
  saml,
  useSsoApi,
} from './test/sso-api';

const ADMIN = ['Access.manageSso'];

describe('gating', () => {
  it('has a menu entry only with the permission', () => {
    const entries = (can: Record<string, boolean>) =>
      visibleGroups(nav, undefined, can).flatMap((g) =>
        g.items.map((i) => i.to),
      );
    expect(entries({})).not.toContain('/sso');
    expect(entries({ 'Access.manageSso': true })).toContain('/sso');
  });

  it('sends a user without the permission away, with no request', async () => {
    const { calls } = useSsoApi({ can: ['TestItem.read'] });
    const { router } = await renderApp('/sso');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(calls.reads).toBe(0);
  });
});

describe('connections', () => {
  it('lists them with what to register at the provider', async () => {
    useSsoApi({ can: ADMIN });
    await renderApp('/sso');
    expect(await screen.findByText('Okta')).toBeVisible();
    expect(screen.getByText('Entra')).toBeVisible();
    expect(
      screen.getByText('https://app.example.com/v1/auth/sso/cb'),
    ).toBeVisible();
    expect(
      screen.getByText('https://app.example.com/v1/auth/sso/saml/acs'),
    ).toBeVisible();
  });

  it('turns a connection on and off', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await screen.findByText('Okta');
    const toggles = screen.getAllByRole('switch');
    await user.click(toggles[0]!);
    await waitFor(() =>
      expect(calls.patched).toEqual([
        {
          id: '22222222-2222-4222-8222-222222222222',
          body: { enabled: true },
        },
      ]),
    );
    expect(await findToast('Okta is on.')).toBeVisible();
  });

  it('adds an OIDC connection, off until switched on', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    expect(await screen.findByText(/No connections yet/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Add a connection' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(
      await within(dialog).findByText('Give the connection a name.'),
    ).toBeVisible();
    expect(calls.created).toEqual([]);

    // Pasted, not typed key by key: the slow part of this test beside other suites.
    for (const [label, value] of [
      ['Name', 'Okta'],
      ['Issuer', 'https://acme.okta.com'],
      ['Client ID', 'abc'],
      ['Client secret', 's3cret'],
    ]) {
      await user.click(within(dialog).getByLabelText(label!));
      await user.paste(value);
    }
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(calls.created).toEqual([
        {
          protocol: 'oidc',
          name: 'Okta',
          enabled: false,
          jitProvisioning: false,
          issuer: 'https://acme.okta.com',
          clientId: 'abc',
          clientSecret: 's3cret',
        },
      ]),
    );
    expect(await screen.findByText('Okta')).toBeVisible();
    expect(await findToast(/^Added Okta\. It is off/)).toBeVisible();
  });

  it('adds a SAML connection', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(
      await screen.findByRole('button', { name: 'Add a connection' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Protocol' }),
    );
    await user.click(await screen.findByRole('option', { name: 'SAML 2.0' }));
    await user.type(within(dialog).getByLabelText('Name'), 'Entra');
    await user.type(
      within(dialog).getByLabelText('Provider entity ID'),
      'https://sts.example.com/idp',
    );
    await user.type(
      within(dialog).getByLabelText('Provider sign-on URL'),
      'https://sts.example.com/sso',
    );
    await user.type(
      within(dialog).getByLabelText('Signing certificate (PEM)'),
      'PEM1',
    );
    await user.click(within(dialog).getByRole('switch', { name: 'On' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.created).toHaveLength(1));
    expect(await findToast(/^Added Entra\. People can sign in/)).toBeVisible();
    expect(calls.created[0]).toMatchObject({
      protocol: 'saml',
      name: 'Entra',
      enabled: true,
      idpEntityId: 'https://sts.example.com/idp',
      idpSsoUrl: 'https://sts.example.com/sso',
      idpCertificates: ['PEM1'],
    });
  });

  it('fills a SAML connection from its metadata URL', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(
      await screen.findByRole('button', { name: 'Add a connection' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Protocol' }),
    );
    await user.click(await screen.findByRole('option', { name: 'SAML 2.0' }));
    await user.type(within(dialog).getByLabelText('Name'), 'Entra');
    const importButton = within(dialog).getByRole('button', { name: 'Import' });
    expect(importButton).toBeDisabled();
    await user.type(
      within(dialog).getByLabelText('Provider metadata URL (optional)'),
      'https://meta.example.com/metadata',
    );
    await user.click(importButton);
    await waitFor(() =>
      expect(within(dialog).getByLabelText('Provider entity ID')).toHaveValue(
        'https://meta.example.com/idp',
      ),
    );
    expect(calls.metadataImports).toEqual([
      'https://meta.example.com/metadata',
    ]);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.created).toHaveLength(1));
    expect(calls.created[0]).toMatchObject({
      protocol: 'saml',
      idpEntityId: 'https://meta.example.com/idp',
      idpSsoUrl: 'https://meta.example.com/sso',
      idpCertificates: ['PEM-A', 'PEM-B'],
    });
  });

  it('says why a metadata import failed, and keeps its URL when the protocol changes', async () => {
    useSsoApi({ can: ADMIN, connections: [] });
    server.use(
      http.post('/v1/sso/saml/metadata', () =>
        problem(422, 'saml_metadata_invalid', { detail: 'Not SAML metadata.' }),
      ),
    );
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(
      await screen.findByRole('button', { name: 'Add a connection' }),
    );
    const dialog = await screen.findByRole('dialog');
    const pick = async (protocol: string) => {
      await user.click(
        within(dialog).getByRole('combobox', { name: 'Protocol' }),
      );
      await user.click(await screen.findByRole('option', { name: protocol }));
    };
    const metadataUrl = () =>
      within(dialog).getByLabelText('Provider metadata URL (optional)');
    await pick('SAML 2.0');
    await user.type(metadataUrl(), 'https://meta.example.com/metadata');
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Not SAML metadata.',
    );
    await pick('OpenID Connect');
    await pick('SAML 2.0');
    expect(metadataUrl()).toHaveValue('https://meta.example.com/metadata');
  });

  it('edits one, keeping the secret unless a new one is typed', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await screen.findByText('Okta');
    await user.click(screen.getAllByRole('button', { name: 'Edit' })[0]!);
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Okta prod');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.patched).toHaveLength(1));
    expect(calls.patched[0]!.body).toEqual({
      name: 'Okta prod',
      enabled: false,
      jitProvisioning: false,
      issuer: 'https://acme.okta.com',
      clientId: 'abc',
    });
  });

  it.each([
    {
      connection: oidc(),
      label: 'Issuer',
      same: 'https://acme.okta.com/',
      other: 'https://acme.example.com',
    },
    {
      connection: saml(),
      label: 'Provider entity ID',
      same: 'https://sts.example.com/idp ',
      other: 'https://sts.example.com/other',
    },
    {
      connection: oauth2(),
      label: 'User info URL',
      same: 'https://open.larksuite.com/v2/user_info',
      other: 'https://open.feishu.cn/open-apis/authen/v1/user_info',
    },
    {
      connection: oauth2(),
      label: 'Subject path',
      same: 'open_id ',
      other: 'union_id',
    },
  ])(
    'says before saving that another provider unlinks people ($label)',
    async ({ connection, label, same, other }) => {
      useSsoApi({ can: ADMIN, connections: [connection] });
      const user = userEvent.setup();
      await renderApp('/sso');
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
      const dialog = await screen.findByRole('dialog');
      const fill = async (value: string) => {
        const field = within(dialog).getByLabelText(label);
        await user.clear(field);
        await user.click(field);
        await user.paste(value);
      };
      await fill(same);
      expect(within(dialog).queryByText(/another provider/)).toBeNull();
      await fill(other);
      expect(within(dialog).getByText(/another provider/)).toBeVisible();
    },
  );

  it.each([oidc(), oauth2()])(
    'sends the new secret typed in an edit ($protocol)',
    async (connection) => {
      const { calls } = useSsoApi({ can: ADMIN, connections: [connection] });
      const user = userEvent.setup();
      await renderApp('/sso');
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
      const dialog = await screen.findByRole('dialog');
      await user.type(within(dialog).getByLabelText('Client secret'), 'n3w');
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(calls.patched).toHaveLength(1));
      expect(calls.patched[0]!.body.clientSecret).toBe('n3w');
    },
  );

  it('adds the next SAML certificate beside the one in use', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await screen.findByText('Entra');
    const save = async (secondCertificate?: string) => {
      await user.click(screen.getAllByRole('button', { name: 'Edit' })[1]!);
      const dialog = await screen.findByRole('dialog');
      if (secondCertificate) {
        await user.type(
          within(dialog).getByLabelText('Second certificate (optional)'),
          secondCertificate,
        );
      }
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      return calls.patched.at(-1)!.body;
    };
    // Untouched, they aren't sent: the API replaces them all.
    expect(await save()).not.toHaveProperty('idpCertificates');
    expect(await save('PEM-B')).toMatchObject({
      idpCertificates: ['PEM-A', 'PEM-B'],
    });
  });

  it('ends a SAML key change by clearing the old certificate', async () => {
    const entra = saml().saml!;
    const [inUse] = entra.idpCertificates;
    const { calls } = useSsoApi({
      can: ADMIN,
      connections: [
        saml({
          saml: {
            ...entra,
            idpCertificates: [
              inUse!,
              { ...inUse!, pem: 'PEM-B', fingerprint256: 'CC:DD' },
            ],
          },
        }),
      ],
    });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    await user.clear(
      within(dialog).getByLabelText('Signing certificate (PEM)'),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.patched).toHaveLength(1));
    expect(calls.patched[0]!.body.idpCertificates).toEqual(['PEM-B']);
  });

  it('fetches the metadata again, links a test sign-in and deletes after confirming', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await screen.findByText('Okta');
    // Off: no test sign-in; on (Entra): a link to the login route.
    const links = screen
      .getAllByText('Test sign-in')
      .map((el) => el.closest('a'))
      .filter((a) => a !== null);
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute(
      'href',
      expect.stringContaining(
        '/v1/auth/sso/11111111-1111-4111-8111-111111111111/33333333',
      ),
    );

    await user.click(
      screen.getByRole('button', { name: 'Fetch metadata again' }),
    );
    await waitFor(() => expect(calls.refreshed).toHaveLength(1));

    await user.click(screen.getAllByRole('button', { name: 'Delete' })[0]!);
    const confirm = await screen.findByRole('alertdialog');
    expect(calls.deleted).toEqual([]);
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(calls.deleted).toEqual(['22222222-2222-4222-8222-222222222222']),
    );
  });
});

describe('domains and SCIM', () => {
  it('adds a domain, shows its record and asks to check it', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'Domains' }));
    expect(await screen.findByText('_sso-verification.acme.com')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Check the record' }));
    await waitFor(() => expect(calls.verified).toHaveLength(1));
    await user.type(screen.getByLabelText('Domain'), 'Example.org');
    await user.click(screen.getByRole('button', { name: 'Add domain' }));
    await waitFor(() => expect(calls.domainsAdded).toEqual(['example.org']));
  });

  it('removes a domain after confirming', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'Domains' }));
    await user.click(
      await screen.findByRole('button', { name: 'Remove acme.com' }),
    );
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Remove acme.com?',
    });
    expect(calls.domainsRemoved).toEqual([]);
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
    expect(await findToast('Removed acme.com.')).toBeVisible();
    expect(calls.domainsRemoved).toEqual([
      '44444444-4444-4444-8444-444444444444',
    ]);
    expect(await screen.findByText('No domains yet.')).toBeVisible();
  });

  it('shows the SCIM endpoint and the API clients that call it', async () => {
    useSsoApi({ can: [...ADMIN, 'Access.manageClients'] });
    server.use(
      http.get('/v1/access/clients', () =>
        HttpResponse.json({
          items: [
            {
              id: '77777777-7777-4777-8777-777777777777',
              name: 'Okta SCIM',
              active: true,
              dailyQuota: null,
              createdAt: '2026-10-17T09:00:00.000Z',
              updatedAt: '2026-10-17T09:00:00.000Z',
              keys: [
                {
                  id: 'k1',
                  keyId: 'abc',
                  createdAt: '2026-10-17T09:00:00.000Z',
                  expiresAt: null,
                  revokedAt: null,
                  lastUsedAt: '2026-10-18T09:00:00.000Z',
                },
              ],
              roles: [],
              webhookEndpoints: [],
            },
          ],
        }),
      ),
    );
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'SCIM' }));
    expect(
      await screen.findByText(`${window.location.origin}/v1/scim`),
    ).toBeVisible();
    expect(await screen.findByText('Okta SCIM')).toBeVisible();
    expect(screen.getByText(/last call/, { selector: 'span' })).toBeVisible();
  });

  it('says what is missing without access to API clients', async () => {
    useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'SCIM' }));
    expect(
      await screen.findByText(/permission to manage API clients/),
    ).toBeVisible();
  });
});

describe('policy', () => {
  it('requires SSO and lists the exempted, who can be released', async () => {
    const { calls } = useSsoApi({
      can: ADMIN,
      policy: {
        requireSso: false,
        updatedAt: null,
        exemptions: [
          {
            userId: '77777777-7777-4777-8777-777777777777',
            email: 'root@acme.com',
            name: 'Root',
            reason: 'Break-glass',
            createdBy: null,
            createdAt: '2026-10-17T09:00:00.000Z',
            mfaEnabled: true,
          },
        ],
      },
    });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'Policy' }));
    expect(await screen.findByText('Root')).toBeVisible();
    await user.click(
      screen.getByRole('switch', { name: 'Require SSO for this workspace' }),
    );
    await waitFor(() => expect(calls.policySet).toEqual([true]));
    expect(await findToast('SSO is now required.')).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: 'End the exemption of Root' }),
    );
    await waitFor(() =>
      expect(calls.exemptionsEnded).toEqual([
        '77777777-7777-4777-8777-777777777777',
      ]),
    );
    expect(await screen.findByText('Nobody is exempted.')).toBeVisible();
  });

  it('shows whose exemption counts for nothing without two-factor', async () => {
    const exempted = (name: string, mfaEnabled: boolean) => ({
      userId: name,
      email: `${name}@acme.com`,
      name,
      reason: 'Break-glass',
      createdBy: null,
      createdAt: '2026-10-17T09:00:00.000Z',
      mfaEnabled,
    });
    useSsoApi({
      can: ADMIN,
      policy: {
        requireSso: true,
        updatedAt: null,
        exemptions: [exempted('Root', true), exempted('Ann', false)],
      },
    });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'Policy' }));
    const note = await screen.findByText(/Two-factor is off/);
    expect(note.closest('li')).toHaveTextContent('Ann');
  });
});

describe('group roles', () => {
  it('maps a group to a role and removes a mapping', async () => {
    const { calls } = useSsoApi({
      can: ADMIN,
      connections: [
        oidc({
          roleMappings: [{ group: 'old', roleId: ROLE_ID }],
          groupsAttribute: null,
        }),
      ],
    });
    const user = userEvent.setup();
    await renderApp('/sso');
    await screen.findByText('Okta');
    await user.click(screen.getByRole('button', { name: 'Group roles' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('old → Editor')).toBeVisible();
    await user.type(
      within(dialog).getByLabelText('Groups attribute or claim'),
      'roles',
    );
    await user.type(within(dialog).getByLabelText('Group'), 'staff');
    await user.click(within(dialog).getByRole('combobox', { name: 'Role' }));
    await user.click(await screen.findByRole('option', { name: 'Editor' }));
    await user.click(
      within(dialog).getByRole('button', { name: 'Add mapping' }),
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Remove old → Editor' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.patched).toHaveLength(1));
    expect(calls.patched[0]!.body).toEqual({
      groupsAttribute: 'roles',
      roleMappings: [{ group: 'staff', roleId: ROLE_ID }],
    });
    expect(await findToast('Saved the group roles of Okta.')).toBeVisible();
  });
});

describe('exemptions', () => {
  it('finds a member among all of them and exempts them with a reason', async () => {
    const { calls } = useSsoApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/sso');
    await user.click(await screen.findByRole('tab', { name: 'Policy' }));
    await user.click(
      await screen.findByRole('button', { name: 'Exempt a member' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Exempt' }));
    expect(await within(dialog).findByText('Choose a member.')).toBeVisible();
    const member = within(dialog).getByRole('combobox', { name: 'Member' });
    expect(member).toHaveAccessibleDescription('Choose a member.');
    await user.click(member);
    // Dice UI takes the text a frame later: typed at once, not key by key.
    fireEvent.change(member, { target: { value: 'ann' } });
    await user.click(await screen.findByRole('option', { name: /Ann/ }));
    expect(screen.queryByRole('option', { name: /Off/ })).toBeNull();
    await user.type(within(dialog).getByLabelText('Reason'), 'IdP outage plan');
    await user.click(within(dialog).getByRole('button', { name: 'Exempt' }));
    await waitFor(() =>
      expect(calls.exemptionsAdded).toEqual([
        { userId: MEMBER_ID, reason: 'IdP outage plan' },
      ]),
    );
    expect(await findToast('Exempted Ann (ann@acme.com).')).toBeVisible();
  });
});

describe('OAuth 2.0 connections', () => {
  async function openOAuth2Dialog(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      await screen.findByRole('button', { name: 'Add a connection' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Protocol' }),
    );
    await user.click(
      await screen.findByRole('option', { name: 'OAuth 2.0 (custom)' }),
    );
    return dialog;
  }

  it('adds a Lark connection from the preset', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    const dialog = await openOAuth2Dialog(user);
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Provider preset' }),
    );
    await user.click(await screen.findByRole('option', { name: 'Lark' }));
    // The preset filled the fields, still editable.
    expect(within(dialog).getByLabelText('Token URL')).toHaveValue(
      'https://open.larksuite.com/open-apis/authen/v2/oauth/token',
    );
    expect(within(dialog).getByLabelText('Subject path')).toHaveValue(
      'open_id',
    );
    await user.type(within(dialog).getByLabelText('Name'), 'Lark');
    await user.type(within(dialog).getByLabelText('Client ID'), 'cli_a1b2c3');
    await user.type(within(dialog).getByLabelText('Client secret'), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.created).toHaveLength(1));
    expect(calls.created[0]).toEqual({
      protocol: 'oauth2',
      name: 'Lark',
      enabled: false,
      jitProvisioning: false,
      preset: { name: 'lark', region: 'lark' },
      authorizationEndpoint:
        'https://accounts.larksuite.com/open-apis/authen/v1/authorize',
      tokenEndpoint:
        'https://open.larksuite.com/open-apis/authen/v2/oauth/token',
      userinfoEndpoint:
        'https://open.larksuite.com/open-apis/authen/v1/user_info',
      clientId: 'cli_a1b2c3',
      clientSecret: 's3cret',
      tokenEndpointAuthMethod: 'client_secret_post',
      scopes: [],
      mapping: {
        root: 'data',
        subject: 'open_id',
        email: 'enterprise_email',
        name: 'name',
        picture: 'avatar_url',
        errorCode: 'code',
        emailVerified: 'verified-domains',
      },
    });
  });

  it('adds a custom connection with scopes and a verified-field email trust', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    const dialog = await openOAuth2Dialog(user);
    await user.type(within(dialog).getByLabelText('Name'), 'Inhouse');
    await user.type(
      within(dialog).getByLabelText('Authorization URL'),
      'https://sso.acme.com/authorize',
    );
    await user.type(
      within(dialog).getByLabelText('Token URL'),
      'https://sso.acme.com/token',
    );
    await user.type(
      within(dialog).getByLabelText('User info URL'),
      'https://sso.acme.com/me',
    );
    await user.type(within(dialog).getByLabelText('Client ID'), 'web');
    await user.type(within(dialog).getByLabelText('Client secret'), 'pw');
    await user.type(within(dialog).getByLabelText('Scopes'), 'profile{Enter}');
    await user.type(within(dialog).getByLabelText('Scopes'), 'email{Enter}');
    await user.type(within(dialog).getByLabelText('Subject path'), 'sub');
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Email trust' }),
    );
    await user.click(
      await screen.findByRole('option', {
        name: 'A field says it’s verified',
      }),
    );
    await user.type(
      within(dialog).getByLabelText('Verified field path'),
      'email_verified',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.created).toHaveLength(1));
    expect(calls.created[0]).toEqual({
      protocol: 'oauth2',
      name: 'Inhouse',
      enabled: false,
      jitProvisioning: false,
      authorizationEndpoint: 'https://sso.acme.com/authorize',
      tokenEndpoint: 'https://sso.acme.com/token',
      userinfoEndpoint: 'https://sso.acme.com/me',
      clientId: 'web',
      clientSecret: 'pw',
      tokenEndpointAuthMethod: 'client_secret_basic',
      scopes: ['profile', 'email'],
      mapping: {
        subject: 'sub',
        emailVerified: { path: 'email_verified' },
      },
    });
  });

  it('adds a public client without a secret, even one typed before', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    const dialog = await openOAuth2Dialog(user);
    for (const [label, value] of [
      ['Name', 'Inhouse'],
      ['Authorization URL', 'https://sso.acme.com/authorize'],
      ['Token URL', 'https://sso.acme.com/token'],
      ['User info URL', 'https://sso.acme.com/me'],
      ['Client ID', 'web'],
      ['Client secret', 'pw'],
      ['Subject path', 'sub'],
    ] as const) {
      await user.type(within(dialog).getByLabelText(label), value);
    }
    await user.click(
      within(dialog).getByRole('combobox', { name: 'Client authentication' }),
    );
    await user.click(
      await screen.findByRole('option', { name: 'None (public client)' }),
    );
    expect(within(dialog).queryByLabelText('Client secret')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.created).toHaveLength(1));
    expect(calls.created[0]).toMatchObject({ tokenEndpointAuthMethod: 'none' });
    expect(calls.created[0]).not.toHaveProperty('clientSecret');
  });

  it('shows the API field errors on their fields', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [] });
    const user = userEvent.setup();
    await renderApp('/sso');
    const dialog = await openOAuth2Dialog(user);
    await user.type(within(dialog).getByLabelText('Name'), 'Inhouse');
    await user.type(
      within(dialog).getByLabelText('Authorization URL'),
      'https://sso.acme.com/authorize',
    );
    // The form accepts http; the API refuses it (400 on the field).
    await user.type(
      within(dialog).getByLabelText('Token URL'),
      'http://sso.acme.com/token',
    );
    await user.type(
      within(dialog).getByLabelText('User info URL'),
      'https://sso.acme.com/me',
    );
    await user.type(within(dialog).getByLabelText('Client ID'), 'web');
    await user.type(within(dialog).getByLabelText('Client secret'), 'pw');
    await user.type(within(dialog).getByLabelText('Subject path'), 'sub');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(
      await within(dialog).findByText('Must be an https URL.'),
    ).toBeVisible();
    expect(within(dialog).getByText('Unknown path.')).toBeVisible();
    expect(calls.created).toHaveLength(1);
  });

  it('edits one without re-sending the secret, and cannot change the protocol', async () => {
    const { calls } = useSsoApi({ can: ADMIN, connections: [oauth2()] });
    const user = userEvent.setup();
    await renderApp('/sso');
    await screen.findByText('Lark');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).queryByRole('combobox', { name: 'Protocol' }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('combobox', { name: 'Provider preset' }),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByText(
        'https://app.example.com/v1/auth/sso/oauth2/callback',
      ),
    ).toBeVisible();
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Lark prod');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.patched).toHaveLength(1));
    const body = calls.patched[0]!.body;
    expect(body).not.toHaveProperty('clientSecret');
    expect(body).not.toHaveProperty('protocol');
    expect(body).toMatchObject({
      name: 'Lark prod',
      clientId: 'cli_a1b2c3',
      tokenEndpointAuthMethod: 'client_secret_post',
      scopes: ['contact:user.email:readonly'],
      mapping: {
        root: 'data',
        subject: 'open_id',
        emailVerified: 'verified-domains',
      },
    });
  });

  it('lists one as ready, with no discovery badge or refresh', async () => {
    useSsoApi({ can: ADMIN, connections: [oauth2()] });
    await renderApp('/sso');
    expect(await screen.findByText('Lark')).toBeVisible();
    expect(screen.getByText(/^Ready:/)).toBeVisible();
    expect(screen.queryByText(/Provider metadata/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Fetch metadata again' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText('https://app.example.com/v1/auth/sso/oauth2/callback'),
    ).toBeVisible();
  });
});
