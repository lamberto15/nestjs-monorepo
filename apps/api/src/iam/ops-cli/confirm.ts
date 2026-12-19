import { Injectable, Optional } from '@nestjs/common';
import { InquirerService, Question, QuestionSet } from 'nest-commander';
import { currentOperator } from './operator.js';
import type { Plan } from './plan.js';

/** The one question every changing command asks (nest-commander's prompts). */
@QuestionSet({ name: 'ops-confirm' })
export class ConfirmQuestions {
  @Question({
    type: 'confirm',
    name: 'proceed',
    message: 'Proceed?',
    default: false,
  })
  parseProceed(value: boolean) {
    return value;
  }
}

/** Raised when the operator declines, or a script forgot `--yes`. */
export class NotConfirmed extends Error {}

/**
 * Shows what a command will do and asks before it does it. `--yes` skips
 * the question (scripts); without it a terminal is needed, so a pipeline
 * that forgot the flag stops instead of hanging or guessing.
 */
@Injectable()
export class Confirmer {
  // nest-commander provides it only in `pnpm ops`; the API and the worker
  // build the commands too (they are their modules' providers), never run them.
  constructor(@Optional() private readonly inquirer?: InquirerService) {}

  async confirm<T>(plan: Plan<T>, yes: boolean | undefined): Promise<void> {
    for (const line of plan.summary) {
      console.log(line);
    }
    if (yes) {
      return;
    }
    if (!process.stdin.isTTY || !this.inquirer) {
      throw new NotConfirmed(
        'No terminal to ask on: run with -it (docker compose run without -T), or pass --yes.',
      );
    }
    const { proceed } = await this.inquirer.ask<{ proceed: boolean }>(
      'ops-confirm',
      undefined,
    );
    if (!proceed) {
      throw new NotConfirmed('Nothing was changed.');
    }
  }
}

/** Every changing command's options. */
export interface ChangeOptions {
  yes?: boolean;
  tenant?: string;
  name?: string;
  admin?: string;
  all?: boolean;
  platform?: boolean;
  before?: string;
}

/** The `--yes` option of every changing command (`@Option(YES)`). */
export const YES = {
  flags: '-y, --yes',
  description: 'do not ask for confirmation (scripts)',
} as const;

/**
 * Shows the plan, asks (unless `--yes`), applies it as the operator of this
 * shell. Output goes straight to stdout, never through the app's logger: a
 * one-time password is on the terminal and nowhere else.
 */
export async function carryOut<T>(
  confirmer: Confirmer,
  plan: Plan<T>,
  options: ChangeOptions,
) {
  await confirmer.confirm(plan, options.yes);
  return plan.apply(currentOperator());
}
