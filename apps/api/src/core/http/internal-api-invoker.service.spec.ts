import { toAgentHttpException } from './internal-api-invoker.service.js';

describe('toAgentHttpException', () => {
  it('appends field validation details from Problem Details errors[]', () => {
    const err = toAgentHttpException(400, {
      code: 'validation_failed',
      detail: 'The request is invalid.',
      errors: [{ path: 'subject', message: 'Required' }],
    });

    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toEqual({
      code: 'validation_failed',
      message: 'The request is invalid. (subject: Required)',
      errors: [{ path: 'subject', message: 'Required' }],
    });
  });

  it('caps formatted field errors at 5 entries with an ellipsis', () => {
    const errors = Array.from({ length: 7 }, (_, i) => ({
      path: `f${i + 1}`,
      message: `err${i + 1}`,
    }));
    const err = toAgentHttpException(400, {
      detail: 'The request is invalid.',
      errors,
    });

    expect(err.getResponse()).toMatchObject({
      message:
        'The request is invalid. (f1: err1; f2: err2; f3: err3; f4: err4; f5: err5, …)',
      errors,
    });
  });

  it('handles payloads without errors[] and plain string responses cleanly', () => {
    const objErr = toAgentHttpException(403, {
      code: 'forbidden',
      title: 'Forbidden',
      fields: ['secret'],
    });
    expect(objErr.getStatus()).toBe(403);
    expect(objErr.getResponse()).toEqual({
      code: 'forbidden',
      message: 'Forbidden',
      fields: ['secret'],
    });

    const strErr = toAgentHttpException(500, 'Upstream failure');
    expect(strErr.getStatus()).toBe(500);
    expect(strErr.getResponse()).toBe('Upstream failure');

    const emptyErr = toAgentHttpException(502, null);
    expect(emptyErr.getStatus()).toBe(502);
    expect(emptyErr.getResponse()).toBe('Request failed.');
  });
});
