import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '@/test/render-app';
import { findToast } from '@/test/toast';
import {
  credential,
  SALES,
  SUPPORT,
  useProviderCredentialsApi,
} from './test/provider-credentials-api';

const READ = ['ProviderCredential.read'];
const ADMIN = [...READ, 'ProviderCredential.update'];

const dialog = async (role = 'dialog') => within(await screen.findByRole(role));

describe('the page', () => {
  it('sends a user without the permission away, with no request', async () => {
    const { calls } = useProviderCredentialsApi({ can: ['TestItem.read'] });
    const { router } = await renderApp('/integrations');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(calls.reads).toBe(0);
  });

  it('shows each key by what it is for: where it is used, whether it works, and only how it ends', async () => {
    useProviderCredentialsApi({
      can: READ,
      items: [
        credential({
          isDefault: true,
          unitIds: [SALES],
          lastUsedAt: '2026-12-02T08:00:00.000Z',
          lastError: 'status 401',
          lastErrorAt: '2026-12-02T09:00:00.000Z',
        }),
      ],
    });
    await renderApp('/integrations');
    const sms = within(
      await screen.findByRole('region', { name: 'Text messages (SMS)' }),
    );
    expect(sms.getByText('Main account')).toBeVisible();
    expect(sms.getByText('Twilio')).toBeVisible();
    expect(sms.getByText('Default')).toBeVisible();
    expect(sms.getByText('AC123')).toBeVisible();
    expect(sms.getByText('Ends in wxyz')).toBeVisible();
    expect(await sms.findByText('Used by Sales')).toBeVisible();
    expect(sms.getByText('Failing')).toBeVisible();
    expect(sms.getByText(/Nothing goes through.*status 401/)).toBeVisible();
    // One that is not connected is there too, with what it can be connected to.
    const mail = within(screen.getByRole('region', { name: 'Email' }));
    expect(
      mail.getByText(/Not connected.*Works with Amazon SES/),
    ).toBeVisible();
    // A reader changes nothing.
    expect(
      screen.queryByRole('button', { name: /^(Connect|Add|Test)/ }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
  });

  it("says that the operators' keys are the platform's", async () => {
    useProviderCredentialsApi({ can: ADMIN, platform: true, items: [] });
    await renderApp('/integrations');
    expect(
      await screen.findAllByText(/server’s own settings name/),
    ).toHaveLength(2);
    expect(screen.getByText(/These are the platform’s own/)).toBeVisible();
  });
});

describe('connecting an account', () => {
  it('asks what the service needs, the secret one hidden, and says that the first is the default', async () => {
    const { calls } = useProviderCredentialsApi({ can: ADMIN, items: [] });
    const user = userEvent.setup();
    await renderApp('/integrations');
    await user.click(
      await screen.findByRole('button', {
        name: 'Connect Text messages (SMS)',
      }),
    );
    const form = await dialog();
    // The only one of its kind is chosen already.
    expect(form.getByRole('combobox', { name: 'Service' })).toHaveTextContent(
      'Twilio',
    );
    expect(form.getByText(/so it becomes the default/)).toBeVisible();
    await user.type(form.getByLabelText('Name'), 'Main account');
    await user.type(form.getByLabelText('Account SID'), 'AC123');
    const token = form.getByLabelText('Auth token');
    expect(token).toHaveAttribute('type', 'password');
    await user.click(form.getByRole('button', { name: 'Save' }));
    expect(await form.findByText('Fill this in.')).toBeVisible();
    expect(calls.saved).toEqual([]);
    await user.type(token, 'the-token');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await findToast('Main account is connected, and is the default.');
    expect(calls.saved).toEqual([
      {
        kind: 'sms',
        provider: 'twilio',
        name: 'Main account',
        fields: { accountSid: 'AC123', authToken: 'the-token' },
      },
    ]);
  });

  it('shows a refusal in the form, on the field it is about when it names one', async () => {
    useProviderCredentialsApi({
      can: ADMIN,
      refusal: {
        status: 400,
        code: 'validation_failed',
        extra: {
          errors: [{ path: 'fields.authToken', message: 'It is too short.' }],
        },
      },
    });
    const user = userEvent.setup();
    await renderApp('/integrations');
    await user.click(
      await screen.findByRole('button', { name: 'Edit Main account' }),
    );
    const form = await dialog();
    await user.click(form.getByRole('button', { name: 'Enter new keys' }));
    await user.type(form.getByLabelText('Auth token'), 'x');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await form.findByText('It is too short.');
    expect(form.getByLabelText('Auth token')).toBeInvalid();
  });

  it('renames one without asking for its keys', async () => {
    const { calls } = useProviderCredentialsApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/integrations');
    await user.click(
      await screen.findByRole('button', { name: 'Edit Main account' }),
    );
    const form = await dialog();
    expect(form.queryByLabelText('Auth token')).toBeNull();
    const name = form.getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Second');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await findToast('Second updated.');
    expect(calls.saved).toEqual([{ name: 'Second' }]);
  });
});

describe('which one is used', () => {
  it('makes one the default after asking, and stops using it', async () => {
    const { calls } = useProviderCredentialsApi({
      can: ADMIN,
      items: [
        credential(),
        credential({ id: SALES, isDefault: true, name: 'B' }),
      ],
    });
    const user = userEvent.setup();
    await renderApp('/integrations');
    await user.click(
      await screen.findByRole('button', {
        name: 'Make Main account the default',
      }),
    );
    const ask = await dialog('alertdialog');
    expect(calls.defaults).toEqual([]);
    await user.click(ask.getByRole('button', { name: 'Make default' }));
    await findToast('Main account is the default.');
    await user.click(
      screen.getByRole('button', { name: 'Stop using B as the default' }),
    );
    await user.click(
      (await dialog('alertdialog')).getByRole('button', { name: 'Stop using' }),
    );
    await findToast('B is no longer the default.');
    expect(calls.defaults).toEqual([
      { kind: 'sms', body: { credentialId: credential().id } },
      { kind: 'sms', body: { credentialId: null } },
    ]);
  });

  it('gives a unit one of its own, and takes it away', async () => {
    const { calls } = useProviderCredentialsApi({
      can: ADMIN,
      items: [credential({ unitIds: [SALES] })],
    });
    const user = userEvent.setup();
    await renderApp('/integrations');
    await user.click(
      await screen.findByRole('button', {
        name: 'Use Main account in a unit',
      }),
    );
    const form = await dialog();
    await user.click(form.getByRole('combobox', { name: 'Unit' }));
    await user.click(await screen.findByRole('option', { name: 'Support' }));
    // One that has its own already is not offered.
    expect(screen.queryByRole('option', { name: 'Sales' })).toBeNull();
    await user.click(form.getByRole('button', { name: 'Save' }));
    await findToast('The unit uses Main account.');
    await user.click(
      await screen.findByRole('button', { name: 'Stop using it in Sales' }),
    );
    await user.click(
      (await dialog('alertdialog')).getByRole('button', { name: 'Stop' }),
    );
    await findToast('Sales uses the default again.');
    expect(calls.defaults).toEqual([
      { kind: 'sms', body: { credentialId: credential().id, unitId: SUPPORT } },
      { kind: 'sms', body: { credentialId: null, unitId: SALES } },
    ]);
  });

  it('asks the service again, and tells what it said', async () => {
    const { calls } = useProviderCredentialsApi({
      can: ADMIN,
      tested: 'status 401',
    });
    const user = userEvent.setup();
    await renderApp('/integrations');
    expect(await screen.findByText('Connected')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Test Main account' }));
    await findToast('Main account was refused: status 401');
    expect(await screen.findByText('Failing')).toBeVisible();
    expect(calls.tested).toEqual([credential().id]);
  });

  it('deletes one after asking', async () => {
    const { calls } = useProviderCredentialsApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/integrations');
    await user.click(
      await screen.findByRole('button', { name: 'Delete Main account' }),
    );
    const ask = await dialog('alertdialog');
    expect(calls.removed).toEqual([]);
    await user.click(ask.getByRole('button', { name: 'Delete' }));
    await findToast('Main account deleted.');
    expect(calls.removed).toEqual([credential().id]);
  });
});
