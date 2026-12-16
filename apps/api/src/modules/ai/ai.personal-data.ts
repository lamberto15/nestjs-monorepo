import { Injectable } from '@nestjs/common';
import {
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from '../../iam/personal-data/personal-data.js';
import { AiRepository } from './ai.repository.js';
import { AiThreadsRepository } from './ai-threads.repository.js';

/** Who a run is asked by once its person is gone. */
const ANONYMIZED = 'anonymized';

/**
 * The person's AI runs (usage metadata) and assistant conversation threads
 * with their messages: all included in their personal-data export. At account
 * erasure, usage rows stay anonymized for quota accounting while chat threads
 * and messages are permanently deleted.
 */
@PersonalData({ name: 'ai', scopes: ['tenant'] })
@Injectable()
export class AiPersonalData implements PersonalDataSection {
  constructor(
    private readonly repository: AiRepository,
    private readonly threads: AiThreadsRepository,
  ) {}

  async *rows({ key }: PersonalDataSubject) {
    let runCursor: string | undefined;
    for (;;) {
      const rows = await this.repository.ofRequester(key, runCursor, 1000);
      if (rows.length === 0) break;
      yield rows.map((row) => ({ kind: 'run', ...row }));
      runCursor = rows[rows.length - 1]!.id;
    }

    let threadCursor: string | undefined;
    for (;;) {
      const threads = await this.threads.threadsOfOwner(key, threadCursor, 500);
      if (threads.length === 0) break;
      yield threads.map((row) => ({ kind: 'thread', ...row }));
      for (const thread of threads) {
        const messages = await this.threads.listMessages(thread.id);
        if (messages.length > 0) {
          yield messages.map((row) => ({ kind: 'message', ...row }));
        }
      }
      threadCursor = threads[threads.length - 1]!.id;
    }
  }

  async erase({ key }: PersonalDataSubject) {
    await this.repository.renameRequester(key, ANONYMIZED);
    await this.threads.deleteAllByOwner(key);
  }
}
