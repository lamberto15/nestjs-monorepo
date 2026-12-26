import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownText } from '@/components/markdown/lazy';
import { useAppForm } from '@/lib/form';
import { renderComponent } from '@/test/render-component';

// The build this tab started with is gone (a deploy since), these files with it.
const { gone } = vi.hoisted(() => ({
  gone: () =>
    Promise.reject(
      new TypeError('Failed to fetch dynamically imported module'),
    ),
}));
vi.mock('./markdown-view', gone);
vi.mock('./markdown-editor', gone);

function Page() {
  const [adding, setAdding] = useState(false);
  const form = useAppForm({
    defaultValues: { title: '', notes: 'Some **bold** text' },
  });
  return (
    <>
      <MarkdownText>A *body*</MarkdownText>
      <form.AppField name="title">
        {(f) => <f.TextField label="Title" />}
      </form.AppField>
      {adding && (
        <form.AppField name="notes">
          {(f) => <f.MarkdownField label="Notes" />}
        </form.AppField>
      )}
      <button onClick={() => setAdding(true)}>Add notes</button>
      <form.Subscribe selector={(state) => state.values.notes}>
        {(notes) => <output>{notes}</output>}
      </form.Subscribe>
    </>
  );
}

describe('the Markdown parts whose files are gone', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keep the page and what was typed: the body as written, the editor as plain text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    await renderComponent(<Page />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This part of the page could not be loaded.',
    );
    expect(screen.getByText('A *body*')).toBeVisible();

    const title = screen.getByRole('textbox', { name: 'Title' });
    await user.type(title, 'Typed');
    await user.click(screen.getByRole('button', { name: 'Add notes' }));
    const notes = await screen.findByRole('textbox', { name: 'Notes' });
    expect(notes).toHaveAccessibleDescription(/editing as plain text/);
    // Key by key: it stays the same field.
    await user.type(notes, ' and more');
    expect(notes).toHaveValue('Some **bold** text and more');
    expect(document.querySelector('output')).toHaveTextContent(
      'Some **bold** text and more',
    );
    expect(title).toHaveValue('Typed');
  });
});
