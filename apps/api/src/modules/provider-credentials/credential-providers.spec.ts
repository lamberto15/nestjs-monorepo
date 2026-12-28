import { z } from 'zod';
import { formFields } from './credential-providers.js';

describe('formFields', () => {
  it("reads a form from the provider's schema", () => {
    expect(
      formFields(
        'mail/own',
        z.object({
          region: z.enum(['eu', 'us']).meta({ title: 'Region' }),
          apiKey: z.string().min(20).meta({ title: 'API key' }),
          note: z.string().optional(),
        }),
        ['apiKey'],
      ),
    ).toEqual([
      {
        name: 'region',
        title: 'Region',
        description: null,
        required: true,
        secret: false,
        options: ['eu', 'us'],
      },
      {
        name: 'apiKey',
        title: 'API key',
        description: null,
        required: true,
        secret: true,
        options: null,
      },
      {
        name: 'note',
        title: 'note',
        description: null,
        required: false,
        secret: false,
        options: null,
      },
    ]);
  });

  it('refuses a declaration that names no secret, or one it lacks, or a field that is no text', () => {
    const schema = z.object({ apiKey: z.string() });
    expect(() => formFields('sms/own', schema, [])).toThrow('secrets');
    expect(() => formFields('sms/own', schema, ['token'])).toThrow('token');
    expect(() =>
      formFields('sms/own', z.object({ port: z.number() }), ['port']),
    ).toThrow('sms/own.port');
  });
});
