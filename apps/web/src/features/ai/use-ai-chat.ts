import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { isApiError } from '@nestjs-monorepo/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/i18n';
import { aiKeys, type AiModelTier } from './api';

interface ProblemBody {
  code?: string;
  detail?: string;
  message?: string;
}

/** Extracts an API Problem Details error code from a `useChat` or API error. */
function parseChatError(error: unknown): {
  code?: string;
  detail?: string;
} {
  if (!error) return {};
  if (isApiError(error)) {
    return {
      code: error.code,
      detail: error.detail ?? error.message,
    };
  }
  if (error instanceof Error) {
    try {
      const parsed = JSON.parse(error.message) as ProblemBody;
      if (parsed && typeof parsed === 'object') {
        return {
          code: typeof parsed.code === 'string' ? parsed.code : undefined,
          detail:
            typeof parsed.detail === 'string'
              ? parsed.detail
              : typeof parsed.message === 'string'
                ? parsed.message
                : undefined,
        };
      }
    } catch {
      // Not JSON (e.g. network error or stream errorText).
    }
    return { detail: error.message || undefined };
  }
  return {};
}

/** The chat with the model: what a request is sent with, and what went wrong. */
export function useAiChat() {
  const { t } = useTranslation('ai');
  const queryClient = useQueryClient();
  const [localError, setLocalError] = useState<unknown>(null);
  const [modelTier, setModelTier] = useState<AiModelTier>('default');

  // The open thread, as the transport and late callbacks read it.
  const threadIdRef = useRef<string | null>(null);
  const modelTierRef = useRef<AiModelTier>('default');

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: `${globalThis.location?.origin ?? ''}/v1/ai/chat`,
        credentials: 'include',
        headers: () => ({ 'Accept-Language': i18n.language }),
        prepareSendMessagesRequest: ({ messages, body }) => {
          const threadId = threadIdRef.current;
          return {
            body: {
              ...body,
              model: modelTierRef.current,
              ...(threadId && { threadId }),
              messages: threadId ? messages.slice(-1) : messages,
            },
          };
        },
      }),
    // Refs never change: named so the React Compiler keeps this memo.
    [threadIdRef, modelTierRef],
  );

  const {
    messages,
    sendMessage,
    stop,
    setMessages,
    status,
    error,
    clearError,
  } = useChat({
    transport,
    onFinish: () => {
      void queryClient.invalidateQueries({ queryKey: aiKeys.threads() });
      void queryClient.invalidateQueries({ queryKey: aiKeys.usage() });
      const tid = threadIdRef.current;
      if (tid) {
        void queryClient.invalidateQueries({ queryKey: aiKeys.thread(tid) });
      }
    },
  });

  const activeError = localError ?? error;
  const parsedError = parseChatError(activeError);
  const errorText = activeError
    ? parsedError.code === 'ai_disabled'
      ? t('errors.disabled')
      : parsedError.code === 'ai_unavailable'
        ? t('errors.unavailable')
        : parsedError.code === 'ai_quota_exceeded'
          ? t('errors.quota')
          : parsedError.code === 'rate_limited'
            ? t('errors.rateLimited')
            : (parsedError.detail ?? t('errors.generic'))
    : undefined;

  const blocked =
    parsedError.code === 'ai_disabled' || parsedError.code === 'ai_unavailable';

  return {
    threadIdRef,
    messages,
    sendMessage,
    stop,
    setMessages,
    status,
    clearError,
    setLocalError,
    errorText,
    blocked,
    modelTier,
    changeModelTier: (next: AiModelTier) => {
      modelTierRef.current = next;
      setModelTier(next);
    },
  };
}
