import {
  createLogger,
  type LogRecord,
  logHooks,
  RedactingConsoleLogger,
} from './logging.js';
import { LogRedaction } from './redaction.js';

const capture = () => {
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
};

describe('the logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes one JSON object per line, with structured params as fields', () => {
    const lines = capture();
    createLogger({ level: 'log', json: true }, new LogRedaction()).log('Paid', {
      orderId: 7,
    });
    expect(JSON.parse(lines.join(''))).toMatchObject({
      level: 'log',
      message: 'Paid',
      orderId: 7,
    });
  });

  it.each([true, false])(
    'keeps the values of a row PostgreSQL refused out of the line (JSON: %s)',
    (json) => {
      const lines = capture();
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
      const logger = createLogger({ level: 'log', json }, new LogRedaction());
      const refused = new Error('Failed query: insert into "users" …', {
        cause: Object.assign(new Error('null value in column "name"'), {
          code: '23502',
          detail: 'Failing row contains (ada@acme.dev, $scrypt$hash, null).',
        }),
      });
      logger.error(refused);
      logger.error('Sign-up failed', { error: refused });
      const text = lines.join('');
      expect(text).toContain('23502');
      expect(text).not.toMatch(/ada@acme|scrypt/);
    },
  );

  it.each([true, false])(
    'masks a secret in the JSON a message or an error quotes (JSON: %s)',
    (json) => {
      const lines = capture();
      const logger = createLogger({ level: 'log', json }, new LogRedaction());
      const answer = '{"user":"ada","password":"hunter2","token": "hunter3"}';
      logger.log(`Provider said ${answer}`);
      logger.log('No sign-in', {
        body: answer,
        error: new Error(`Provider said ${answer}`),
      });
      const text = lines.join('');
      expect(text.match(/ada/g)).toHaveLength(3);
      expect(text).not.toContain('hunter');
      if (json) lines.forEach((line) => JSON.parse(line) as unknown);
    },
  );

  it('writes readable text when JSON is off', () => {
    const lines = capture();
    createLogger({ level: 'log', json: false }, new LogRedaction()).log(
      'hello',
    );
    expect(lines.join('')).toContain('hello');
    expect(() => JSON.parse(lines.join(''))).toThrow();
  });

  it('hands every line it writes to logHooks.emit, its secrets masked', () => {
    capture();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const records: LogRecord[] = [];
    logHooks.emit = (record) => records.push(record);
    try {
      const logger = createLogger(
        { level: 'log', json: true },
        new LogRedaction(),
      );
      logger.log(
        'Called with Bearer abc.def.ghi',
        {
          orderId: 7,
          password: 'hunter2',
          error: 'No answer from redis://app:hunter3@cache:6379',
          nested: { a: 1 },
        },
        'Billing',
      );
      logger.error('Failed', 'Error: at Bearer abc.def.ghi', 'Billing');
    } finally {
      delete logHooks.emit;
    }
    const sent = JSON.stringify(records);
    expect(sent).not.toContain('abc.def.ghi');
    expect(sent).not.toContain('hunter2');
    expect(records[0]).toMatchObject({
      level: 'log',
      context: 'Billing',
      attributes: {
        orderId: 7,
        error: 'No answer from redis://app:[REDACTED]@cache:6379',
      },
    });
    expect(records[0].attributes).not.toHaveProperty('nested');
    expect(records[1]).toMatchObject({ level: 'error', message: 'Failed' });
    expect(records[1].error).toContain('Error: at Bearer');
  });

  it('drops the levels below the configured one', () => {
    const lines = capture();
    const logger = createLogger(
      { level: 'warn', json: true },
      new LogRedaction(),
    );
    logger.log('quiet');
    logger.warn('loud');
    expect(lines.join('')).toContain('loud');
    expect(lines.join('')).not.toContain('quiet');
  });

  it('adds what correlation() returns to JSON and text lines', () => {
    class Traced extends RedactingConsoleLogger {
      protected override correlation() {
        return { traceId: 'abc123' };
      }
    }
    const lines = capture();
    new Traced({ json: true }, new LogRedaction()).log('hello');
    new Traced({ json: false }, new LogRedaction()).log('hello');
    const [json, text] = lines;
    expect(JSON.parse(json).traceId).toBe('abc123');
    expect(text).toContain('[traceId abc123]');
  });
});
