import type { UIMessage } from 'ai';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useOnSessionChange } from '@/hooks/use-on-session-change';
import {
  aiKeys,
  aiThreadQuery,
  aiThreadsQuery,
  createAiThread,
  deleteAiThread,
  rewindAiThread,
  type AiThreadDetail,
} from './api';
import type { useAiChat } from './use-ai-chat';

function toUiMessages(messages: AiThreadDetail['messages']): UIMessage[] {
  return messages.map((msg) => ({
    id: msg.id,
    role: msg.role,
    parts: msg.parts as UIMessage['parts'],
  }));
}

/** The saved threads, and which of them the chat shows. */
export function useAiThreads({
  open,
  chat,
  onReset,
  onNewChat,
}: {
  open: boolean;
  chat: ReturnType<typeof useAiChat>;
  /** Drop what belongs to the thread being left. */
  onReset: () => void;
  onNewChat: () => void;
}) {
  const { threadIdRef, stop, setMessages, clearError, setLocalError } = chat;
  const queryClient = useQueryClient();
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [hydratedThreadId, setHydratedThreadId] = useState<string | null>(null);
  const [scrollerSession, setScrollerSession] = useState(0);
  const [creatingThread, setCreatingThread] = useState(false);

  const threadsQuery = useQuery({
    ...aiThreadsQuery,
    enabled: open,
    meta: { errorToast: false },
  });

  const activeThreadQuery = useQuery({
    ...aiThreadQuery(activeThreadId ?? ''),
    enabled: open && activeThreadId !== null,
    meta: { errorToast: false },
  });

  const deleteThreadMutation = useMutation({
    mutationFn: (id: string) => deleteAiThread(id),
    onSuccess: (_data, deletedId) => {
      void queryClient.invalidateQueries({ queryKey: aiKeys.threads() });
      queryClient.removeQueries({ queryKey: aiKeys.thread(deletedId) });
      if (threadIdRef.current === deletedId) {
        startNewChat();
      }
    },
  });

  const rewindMutation = useMutation({
    mutationFn: (messageId: string) => {
      const id = threadIdRef.current;
      if (!id) throw new Error('No active thread.');
      return rewindAiThread(id, messageId);
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(aiKeys.thread(updated.id), updated);
      setHydratedThreadId(updated.id);
      setMessages(toUiMessages(updated.messages));
      void queryClient.invalidateQueries({ queryKey: aiKeys.threads() });
    },
    onError: (err) => {
      setLocalError(err);
    },
  });

  const show = (id: string | null) => {
    void stop();
    threadIdRef.current = id;
    setActiveThreadId(id);
    setHydratedThreadId(null);
    setScrollerSession((n) => n + 1);
    setMessages([]);
    onReset();
    setLocalError(null);
    clearError();
  };

  const startNewChat = () => {
    show(null);
    onNewChat();
  };

  // Hydrate messages when a saved thread finishes loading from Postgres.
  useEffect(() => {
    const data = activeThreadQuery.data;
    if (!data || data.id !== activeThreadId) return;
    if (hydratedThreadId === data.id) return;
    setHydratedThreadId(data.id);
    setMessages(toUiMessages(data.messages));
  }, [activeThreadQuery.data, activeThreadId, hydratedThreadId, setMessages]);

  // A session change (another tenant or account, an impersonation, sign-out)
  // clears the thread so the previous context never rides across.
  useOnSessionChange(() => {
    show(null);
    void queryClient.invalidateQueries({ queryKey: aiKeys.threads() });
    void queryClient.invalidateQueries({ queryKey: aiKeys.usage() });
  });

  const threadTokens = useMemo(() => {
    const rows = activeThreadQuery.data?.messages ?? [];
    return rows.reduce(
      (acc, m) => ({
        input: acc.input + m.inputTokens,
        cached: acc.cached + m.cachedInputTokens,
        output: acc.output + m.outputTokens,
      }),
      { input: 0, cached: 0, output: 0 },
    );
  }, [activeThreadQuery.data?.messages]);

  /** False when none could be made; the chat then says why. */
  const createThread = async () => {
    setCreatingThread(true);
    try {
      const created = await createAiThread();
      threadIdRef.current = created.id;
      setActiveThreadId(created.id);
      setHydratedThreadId(created.id);
      return true;
    } catch (err) {
      setLocalError(err);
      return false;
    } finally {
      setCreatingThread(false);
    }
  };

  const items = threadsQuery.data?.items ?? [];
  const loadingThread =
    activeThreadId !== null &&
    hydratedThreadId !== activeThreadId &&
    activeThreadQuery.isLoading;

  return {
    items,
    loading: threadsQuery.isLoading,
    activeThreadId,
    activeThread: activeThreadQuery.data,
    loadingThread,
    threadTokens,
    scrollerSession,
    creating: creatingThread,
    rewinding: rewindMutation.isPending,
    rewind: rewindMutation.mutate,
    deleting: deleteThreadMutation.isPending,
    remove: deleteThreadMutation.mutate,
    show,
    startNewChat,
    createThread,
  };
}
