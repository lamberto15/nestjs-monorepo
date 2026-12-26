import { FORM_STATUSES } from './forms.tables.js';
import { FormsAgentTools, listFormsInput } from './forms.tools.js';

describe('FormsAgentTools', () => {
  it('filters by each status a form has, as GET /v1/forms does', async () => {
    const page = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const settings = { get: vi.fn().mockResolvedValue(true) };
    const tools = new FormsAgentTools({ page } as never, settings as never);
    for (const status of FORM_STATUSES) {
      await tools.listForms(listFormsInput.parse({ status }), {}, {} as never);
    }
    expect(page).toHaveBeenCalledTimes(FORM_STATUSES.length);
  });
});
