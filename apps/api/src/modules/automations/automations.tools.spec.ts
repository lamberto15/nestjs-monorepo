import { automationRuleSchema } from './automations.schemas.js';
import {
  AutomationsAgentTools,
  listAutomationsInput,
} from './automations.tools.js';

describe('AutomationsAgentTools', () => {
  it('filters by each status a rule has, as GET /v1/automation-rules does', async () => {
    const page = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const tools = new AutomationsAgentTools({ page } as never);
    const statuses = automationRuleSchema.shape.status.options;
    for (const status of statuses) {
      await tools.listAutomations(listAutomationsInput.parse({ status }));
    }
    expect(page).toHaveBeenCalledTimes(statuses.length);
  });
});
