import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { renderComponent } from '@/test/render-component';
import { problem, server } from '@/test/server';
import { expectNoToast } from '@/test/toast';
import { DuplicatesPanel } from './duplicates-panel';

const ID = '0199a3f2-0000-7000-8000-00000000c001';

/** The panel with one duplicate, its merge dialog open. */
async function openDialog() {
  server.use(
    http.get(`/v1/test-items/${ID}/duplicates`, () =>
      HttpResponse.json({
        items: [
          { id: 'd1', matched: [['title']], record: { id: 'd1', title: 'A' } },
        ],
      }),
    ),
  );
  await renderComponent(
    <DuplicatesPanel
      base="/v1/test-items/{id}"
      id={ID}
      listPath="/v1/test-items"
      canMerge
    />,
  );
  await userEvent.click(
    await screen.findByRole('button', { name: 'Merge into this record' }),
  );
  return screen.findByRole('dialog');
}

describe('a refused merge', () => {
  it("says what the API says of the value chosen, by the field's label, once", async () => {
    server.use(
      http.post(`/v1/test-items/${ID}/merge/preview`, () =>
        HttpResponse.json({
          survivor: {},
          duplicate: {},
          fields: [
            {
              name: 'custom.vat',
              label: 'VAT number',
              survivor: null,
              duplicate: 'old',
              differs: true,
              keep: 'survivor',
            },
          ],
          result: {},
          moves: { references: [] },
        }),
      ),
      http.post(`/v1/test-items/${ID}/merge`, () =>
        problem(400, 'validation_failed', {
          detail: 'The request is invalid.',
          errors: [
            {
              path: 'custom.vat',
              message: 'Does not match the expected format.',
            },
          ],
        }),
      ),
    );
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole('checkbox'));
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Merge' }),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'VAT number: Does not match the expected format.',
    );
    await expectNoToast();
  });

  it('says once why it cannot be previewed', async () => {
    server.use(
      http.post(`/v1/test-items/${ID}/merge/preview`, () =>
        problem(409, 'legal_hold'),
      ),
    );
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'legal_hold (test)',
    );
    await expectNoToast();
  });
});
