import {
  ConsoleLogger,
  type ConsoleLoggerOptions,
  type LogLevel,
} from '@nestjs/common';
import { loggingConfig } from './logging.config.js';
import { type LogRedaction, logRedaction } from './redaction.js';
import { secretVariables } from '../config/secret-files.js';

const LEVELS: LogLevel[] = [
  'verbose',
  'debug',
  'log',
  'warn',
  'error',
  'fatal',
];

/**
 * What another module adds to the log without this one knowing it, set when
 * that module's file loads: `correlation` gives fields for every line (the
 * active trace id, from core/observability), `problem` hears every error
 * and warning's message, `emit` gets every line written, redacted (to send
 * it beside its trace, core/observability).
 */
export const logHooks: {
  correlation?: () => Record<string, string>;
  problem?: (message: unknown) => void;
  emit?: (record: LogRecord) => void;
} = {};

/** A line as `logHooks.emit` gets it: secrets already masked. */
export interface LogRecord {
  level: LogLevel;
  message: string;
  context?: string;
  /** The stack trace of an error. */
  error?: string;
  /** The line's structured params with a plain value. */
  attributes?: Record<string, string | number | boolean>;
}

/**
 * Nest's ConsoleLogger with the secrets kept out. Its own `redact` option
 * masks the declared keys in structured params and logged objects; what it
 * leaves as is (string messages, an error's message, the stack trace) goes
 * through the text patterns here, on the whole line about to be written. The
 * hooks are ConsoleLogger's own for subclasses: `formatMessage` is the text
 * line, `stringifyJsonLogObject` the JSON one, `printStackTrace` the stack
 * text mode writes after an error.
 */
export class RedactingConsoleLogger extends ConsoleLogger {
  constructor(
    options: ConsoleLoggerOptions,
    private readonly redaction: LogRedaction,
  ) {
    super({ ...options, redact: redaction.paths() });
  }

  /** Fields added to every line (logHooks.correlation). */
  protected correlation(): Record<string, string> {
    return logHooks.correlation?.() ?? {};
  }

  override error(message: unknown, ...rest: unknown[]) {
    logHooks.problem?.(message);
    super.error(message, ...rest);
  }

  override warn(message: unknown, ...rest: unknown[]) {
    logHooks.problem?.(message);
    super.warn(message, ...rest);
  }

  protected override formatMessage(
    logLevel: LogLevel,
    message: unknown,
    pidMessage: string,
    formattedLogLevel: string,
    contextMessage: string,
    timestampDiff: string,
    params?: Record<string, unknown>,
  ): string {
    const extra = Object.entries(this.correlation())
      .map(([key, value]) => `[${key} ${value}] `)
      .join('');
    return this.redaction.redactText(
      super.formatMessage(
        logLevel,
        message,
        pidMessage,
        formattedLogLevel,
        contextMessage + extra,
        timestampDiff,
        params,
      ),
    );
  }

  protected override stringifyJsonLogObject(
    logObject: Record<string, unknown>,
  ): string {
    return this.redaction.redactText(
      super.stringifyJsonLogObject({ ...logObject, ...this.correlation() }),
    );
  }

  /**
   * JSON escapes the quotes of a text, so the `{"password":"…"}` a message
   * quotes no longer reads as a name and its value once the line is written:
   * such a text is masked first.
   */
  protected override stringifyReplacer(key: string, value: unknown): unknown {
    const written = super.stringifyReplacer(key, value);
    return typeof written === 'string' && written.includes('"')
      ? this.redaction.redactText(written)
      : written;
  }

  protected override printStackTrace(stack: string) {
    super.printStackTrace(stack && this.redaction.redactText(stack));
  }

  protected override printMessages(
    messages: unknown[],
    context?: string,
    logLevel: LogLevel = 'log',
    writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
    params?: Record<string, unknown>,
  ) {
    super.printMessages(
      messages,
      context,
      logLevel,
      writeStreamType,
      errorStack,
      params,
    );
    const emit = logHooks.emit;
    if (!emit) {
      return;
    }
    try {
      const attributes = this.plainValues(this.redact(params));
      for (const message of messages) {
        emit({
          level: logLevel,
          message: this.redaction.redactText(this.text(message)),
          context,
          ...(typeof errorStack === 'string' && {
            error: this.redaction.redactText(errorStack),
          }),
          ...(attributes && { attributes }),
        });
      }
    } catch {
      // A line that can't be sent on is still printed above.
    }
  }

  /** The message as text, its declared keys masked (`redact`). */
  private text(message: unknown): string {
    const value = this.redact(this.resolveMessage(message));
    if (typeof value === 'string') {
      return value;
    }
    return value instanceof Error ? value.message : JSON.stringify(value);
  }

  /** The params with a plain value, a text (an error's, a URL) masked as the line's is. */
  private plainValues(params: unknown) {
    if (!params || typeof params !== 'object') {
      return undefined;
    }
    const entries = Object.entries(params).flatMap(
      ([key, value]): [string, string | number | boolean][] => {
        if (typeof value === 'string') {
          return [[key, this.redaction.redactText(value)]];
        }
        return typeof value === 'number' || typeof value === 'boolean'
          ? [[key, value]]
          : [];
      },
    );
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
}

/**
 * The application's logger: JSON, one object per line, in production; readable
 * text in development (LOG_FORMAT, LOG_LEVEL: logging.config.ts). Structured
 * params (`logger.log('Paid', { orderId })`) stay fields of the entry. Logs
 * go to stdout. Building it closes the secret list (redaction.ts).
 */
export function createLogger(
  config: { level: LogLevel; json: boolean } = loggingConfig(),
  redaction: LogRedaction = logRedaction,
  overrides: Partial<ConsoleLoggerOptions> = {},
) {
  const logger = new RedactingConsoleLogger(
    {
      json: config.json,
      // Request fields (requestId, status…) are columns in a log pipeline, not nested.
      flattenParams: true,
      logLevels: LEVELS.slice(LEVELS.indexOf(config.level)),
      ...overrides,
    },
    redaction,
  );
  if (!redaction.frozen) {
    // The variables the modules' configs marked with secret().
    redaction.declare({ fields: [...secretVariables] });
  }
  redaction.freeze('createLogger()');
  return logger;
}
