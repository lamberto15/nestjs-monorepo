import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { RecordPanels } from '@/components/records/panels/record-panels';
import { TEST_RECORD, usePanelsApi } from '@/test/panels-api';
import { renderComponent } from '@/test/render-component';
import { JournalPanel } from './journal-panel';

const ID = '0199a3f2-0000-7000-8000-000000000601';

const entry = (n: number) => ({
  id: `j${n}`,
  at: new Date(Date.UTC(2026, 9, 1, 0, n)).toISOString(),
  kind: 'note',
  text: `Entry ${n}`,
});

const mount = (canWrite: boolean) =>
  renderComponent(
    <JournalPanel base={TEST_RECORD.path} id={ID} canWrite={canWrite} />,
  );

const items = async () =>
  within(await screen.findByRole('list', { name: 'Journal' })).getAllByRole(
    'listitem',
  );

describe('journal', () => {
  it('shows the entries newest first, with kind, text, author and data', async () => {
    usePanelsApi({
      journal: [
        { ...entry(1), author: 'system:dunning', authorName: null },
        {
          ...entry(2),
          kind: 'call',
          data: { seconds: 42, outcome: 'no-answer' },
        },
      ],
    });
    await mount(false);
    await screen.findByText('Entry 2');
    const text = screen.getByRole('list', { name: 'Journal' }).textContent!;
    expect(text.indexOf('Entry 2')).toBeLessThan(text.indexOf('Entry 1'));
    expect(screen.getByText('call')).toBeVisible();
    expect(screen.getByText('By Maya Patel')).toBeVisible();
    expect(screen.getByText('By System')).toBeVisible();
    expect(screen.getByText('seconds: 42')).toBeVisible();
    expect(screen.getByText('outcome: no-answer')).toBeVisible();
    // Read-only, and one page holds it all.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('loads the next page', async () => {
    usePanelsApi({ journal: Array.from({ length: 21 }, (_, n) => entry(n)) });
    await mount(false);
    expect(await screen.findByText('Entry 20')).toBeVisible();
    expect(screen.queryByText('Entry 0')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Entry 0')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('adds an entry, shows it and clears the text', async () => {
    const calls = usePanelsApi();
    await mount(true);
    await screen.findByText('No journal entries yet.');
    await userEvent.type(screen.getByLabelText('Entry'), 'Called them');
    await userEvent.click(screen.getByRole('button', { name: 'Add entry' }));
    expect(await items()).toHaveLength(1);
    expect(screen.getByText('Called them', { selector: 'p' })).toBeVisible();
    expect(screen.getByLabelText('Entry')).toHaveValue('');
    expect(calls.journaled).toEqual([{ kind: 'note', text: 'Called them' }]);
  });

  it('refuses a kind with a space before sending', async () => {
    const calls = usePanelsApi();
    await mount(true);
    const kind = screen.getByLabelText('Kind');
    await userEvent.clear(kind);
    await userEvent.type(kind, 'phone call');
    await userEvent.type(screen.getByLabelText('Entry'), 'Hello');
    await userEvent.click(screen.getByRole('button', { name: 'Add entry' }));
    expect(await screen.findByText(/Use up to 50 lowercase/)).toBeVisible();
    expect(kind).toHaveAttribute('aria-invalid', 'true');
    expect(calls.journaled).toEqual([]);
  });

  it("is a tab of the record's panels, when the subject has a journal", async () => {
    usePanelsApi({ capabilities: { journal: true } });
    await renderComponent(
      <RecordPanels
        subject={TEST_RECORD.subject}
        path={TEST_RECORD.path}
        id={ID}
      />,
      { can: ['TestItem.read'] },
    );
    await userEvent.click(await screen.findByRole('tab', { name: 'Journal' }));
    expect(await screen.findByText('No journal entries yet.')).toBeVisible();
    expect(screen.queryByLabelText('Kind')).toBeNull();
  });
});
