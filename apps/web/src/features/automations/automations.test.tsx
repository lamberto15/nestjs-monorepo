import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { nav, visibleGroups } from '@/nav';
import { renderApp } from '@/test/render-app';
import { problem, server } from '@/test/server';
import { findToast } from '@/test/toast';
import { RULE_ID, rule, useAutomationsApi } from './test/automations-api';

const ADMIN = ['AutomationRule.read', 'AutomationRule.configure'];

describe('gating', () => {
  it('has a menu entry only with the permission', () => {
    const entries = (can: Record<string, boolean>) =>
      visibleGroups(nav, undefined, can).flatMap((g) =>
        g.items.map((i) => i.to),
      );
    expect(entries({})).not.toContain('/automations');
    expect(entries({ 'AutomationRule.read': true })).toContain('/automations');
  });

  it('sends a user without the permission away', async () => {
    useAutomationsApi({ can: ['Note.read'] });
    const { router } = await renderApp('/automations');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('shows the rules read-only without AutomationRule.configure', async () => {
    useAutomationsApi({ can: ['AutomationRule.read'] });
    await renderApp('/automations');
    expect(await screen.findByText('Tag urgent notes')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New rule' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Activate' })).toBeNull();
  });
});

describe('the rules', () => {
  it('activates a draft, and shows a rule’s failed runs', async () => {
    const { calls } = useAutomationsApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/automations');
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Draft')).toBeVisible();
    await user.click(within(table).getByRole('button', { name: 'Activate' }));
    await findToast('Tag urgent notes is active.');
    expect(calls.activated).toEqual([{ id: RULE_ID, version: 1 }]);
    expect(await within(table).findByText('Active')).toBeVisible();

    await user.click(
      screen.getByRole('button', { name: 'Runs of Tag urgent notes' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Failed')).toBeVisible();
    expect(within(dialog).getByText('notify: no_recipient')).toBeVisible();
  });

  it('shows a rule as it is now when it changed before they activated it', async () => {
    useAutomationsApi({ can: ADMIN });
    const user = userEvent.setup();
    await renderApp('/automations');
    expect(await screen.findByText('v1')).toBeVisible();
    server.use(
      http.get('/v1/automation-rules', () =>
        HttpResponse.json({ items: [rule({ version: 2 })], nextCursor: null }),
      ),
      http.post('/v1/automation-rules/:id/activate', () =>
        problem(409, 'automation_changed', { detail: 'The rule changed.' }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Activate' }));
    await findToast('The rule changed.');
    expect(await screen.findByText('v2')).toBeVisible();
    expect(screen.getByText('Draft')).toBeVisible();
  });

  it('shows why a rule was disabled', async () => {
    useAutomationsApi({
      can: ADMIN,
      rules: [rule({ status: 'disabled', disabledReason: 'failing' })],
    });
    await renderApp('/automations');
    expect(await screen.findByText('kept failing')).toBeVisible();
  });
});

describe('the builder', () => {
  it('simulates a draft without saving it, then saves it', async () => {
    const { calls } = useAutomationsApi({ can: ADMIN, rules: [] });
    const user = userEvent.setup();
    await renderApp('/automations');
    await user.click(await screen.findByRole('button', { name: 'New rule' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Shout');
    await user.type(
      within(dialog).getByLabelText('Expression'),
      "title == 'urgent'",
    );
    await user.click(within(dialog).getByRole('combobox', { name: 'Field' }));
    await user.click(await screen.findByRole('option', { name: 'title' }));
    await user.type(within(dialog).getByLabelText('Value'), 'Urgent');

    await user.click(within(dialog).getByRole('button', { name: 'Simulate' }));
    const result = await within(dialog).findByRole('region', {
      name: 'Simulation',
    });
    expect(within(result).getByText('An urgent note')).toBeVisible();
    expect(within(result).getByText('title = "Urgent"')).toBeVisible();
    expect(calls.simulated).toEqual([
      {
        subject: 'Note',
        trigger: 'created',
        field: null,
        condition: "title == 'urgent'",
        actions: [{ type: 'setField', field: 'title', value: 'Urgent' }],
        limit: 20,
      },
    ]);
    expect(calls.created).toEqual([]);

    await user.click(
      within(dialog).getByRole('button', { name: 'Save the draft' }),
    );
    await findToast('Rule saved as a draft.');
    expect(calls.created).toEqual([
      {
        name: 'Shout',
        subject: 'Note',
        trigger: 'created',
        field: null,
        condition: "title == 'urgent'",
        actions: [{ type: 'setField', field: 'title', value: 'Urgent' }],
      },
    ]);
  });

  it('offers only the fields a rule may set', async () => {
    useAutomationsApi({ can: ADMIN, rules: [] });
    const user = userEvent.setup();
    await renderApp('/automations');
    await user.click(await screen.findByRole('button', { name: 'New rule' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('combobox', { name: 'Field' }));
    expect(await screen.findByRole('option', { name: 'title' })).toBeVisible();
    expect(
      screen.getAllByRole('option').map((option) => option.textContent),
    ).toEqual(['title', 'body', 'priority', 'urgent']);
  });

  it('sets a number and a yes/no field as what they are', async () => {
    const { calls } = useAutomationsApi({ can: ADMIN, rules: [] });
    const user = userEvent.setup();
    await renderApp('/automations');
    await user.click(await screen.findByRole('button', { name: 'New rule' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Raise');
    await user.click(within(dialog).getByRole('combobox', { name: 'Field' }));
    await user.click(await screen.findByRole('option', { name: 'priority' }));
    await user.type(
      within(dialog).getByRole('spinbutton', { name: 'Value' }),
      '3',
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Add an action' }),
    );
    await user.click(
      within(dialog).getAllByRole('combobox', { name: 'Field' })[1]!,
    );
    await user.click(await screen.findByRole('option', { name: 'urgent' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Value' }));
    await user.click(
      within(dialog).getByRole('button', { name: 'Save the draft' }),
    );
    await findToast('Rule saved as a draft.');
    expect(calls.created[0]!.actions).toEqual([
      { type: 'setField', field: 'priority', value: 3 },
      { type: 'setField', field: 'urgent', value: true },
    ]);
  });

  it('keeps an empty yes/no of a rule made through the API', async () => {
    const actions = [{ type: 'setField', field: 'urgent', value: null }];
    useAutomationsApi({ can: ADMIN, rules: [rule({ actions })] });
    let saved: unknown;
    server.use(
      http.patch('/v1/automation-rules/:id', async ({ request }) => {
        saved = await request.json();
        return HttpResponse.json(rule({ actions, version: 2 }));
      }),
    );
    const user = userEvent.setup();
    await renderApp('/automations');
    await user.click(
      await screen.findByRole('button', { name: 'Edit Tag urgent notes' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), ' now');
    await user.click(
      within(dialog).getByRole('button', { name: 'Save the draft' }),
    );
    await waitFor(() =>
      expect(saved).toMatchObject({ name: 'Tag urgent notes now', actions }),
    );
  });
});
