import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiAction } from './api';

/** Once the user decides on proposed writes: refresh the data, tell the model. */
export function useDecisionFollowUp({
  busy,
  submit,
}: {
  busy: boolean;
  submit: (text: string) => Promise<void>;
}) {
  const { t } = useTranslation('ai');
  const queryClient = useQueryClient();
  // What to tell the model of a decision made while the answer still streams.
  const followUpRef = useRef<string | null>(null);

  useEffect(() => {
    const text = followUpRef.current;
    if (text === null || busy) return;
    followUpRef.current = null;
    void submit(text);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once the answer ends: `submit` reads the chat as it is then.
  }, [busy]);

  const onActionsDecided = (actions: AiAction[]) => {
    if (
      actions.some(
        (action) =>
          action.action === 'api.call' && action.status === 'executed',
      )
    ) {
      void queryClient.invalidateQueries({
        predicate: (q) => {
          const head = q.queryKey[0];
          return head !== 'ai' && head !== 'features' && head !== 'auth';
        },
      });
    } else {
      void queryClient.invalidateQueries({
        queryKey: ['settings'],
      });
      void queryClient.invalidateQueries({
        queryKey: ['access'],
      });
    }
    // One message for a batch: a turn of the model per card would be 13 for 13.
    const text = actions
      .flatMap((action) =>
        action.status === 'executed'
          ? [
              t('assistant.confirmation.approvedFollowUp', {
                summary: action.summary,
              }),
            ]
          : action.status === 'denied'
            ? [
                t('assistant.confirmation.deniedFollowUp', {
                  summary: action.summary,
                }),
              ]
            : [],
      )
      .join('\n');
    if (!text) return;
    if (busy) followUpRef.current = text;
    else void submit(text);
  };

  return {
    onActionsDecided,
    clear: () => {
      followUpRef.current = null;
    },
  };
}
