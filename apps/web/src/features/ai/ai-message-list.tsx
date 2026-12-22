import type { useChat } from '@ai-sdk/react';
import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@nestjs-monorepo/ui/components/message-scroller';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@nestjs-monorepo/ui/components/trace';
import { CircleAlertIcon, SparklesIcon } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckpointMarker } from './ai-assistant-elements';
import { ChatMessageRow } from './ai-message-row';
import type { AiAction, AiThreadDetail } from './api';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function AutoScrollFollower({
  scrollTrigger,
  status,
}: {
  scrollTrigger: number;
  status: string;
}) {
  const { scrollToEnd } = useMessageScroller();

  useEffect(() => {
    if (scrollTrigger === 0 && status !== 'submitted') return;
    const raf = window.requestAnimationFrame(() => {
      scrollToEnd({ behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [scrollTrigger, status, scrollToEnd]);

  return null;
}

export function AiMessageList({
  scrollerSession,
  scrollTrigger,
  status,
  messages,
  loadingThread,
  activeThreadId,
  activeThread,
  busy,
  blocked,
  errorText,
  rewinding,
  onRewind,
  onSend,
  onActionsDecided,
}: {
  scrollerSession: number;
  scrollTrigger: number;
  status: ReturnType<typeof useChat>['status'];
  messages: ReturnType<typeof useChat>['messages'];
  loadingThread: boolean;
  activeThreadId: string | null;
  activeThread: AiThreadDetail | undefined;
  busy: boolean;
  blocked: boolean;
  errorText: string | undefined;
  rewinding: boolean;
  onRewind: (messageId: string) => void;
  onSend: (text: string) => void;
  onActionsDecided: (actions: AiAction[]) => void;
}) {
  const { t } = useTranslation('ai');

  const starters = [
    t('assistant.starters.permissions'),
    t('assistant.starters.setup'),
    t('assistant.starters.workspace'),
  ];

  return (
    <MessageScrollerProvider
      key={scrollerSession}
      autoScroll
      defaultScrollPosition="end"
      scrollEdgeThreshold={64}
    >
      <AutoScrollFollower scrollTrigger={scrollTrigger} status={status} />
      <MessageScroller className="flex-1">
        <MessageScrollerViewport
          role="log"
          aria-live="polite"
          aria-label={t('assistant.title')}
        >
          <MessageScrollerContent className="p-4">
            {loadingThread ? (
              <div
                role="status"
                aria-label={t('assistant.loadingThread')}
                className="flex flex-col gap-3"
              >
                <Skeleton className="ms-auto h-10 w-2/3" />
                <Skeleton className="h-16 w-4/5" />
              </div>
            ) : messages.length === 0 ? (
              <div className="my-auto flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                  <p className="font-medium text-foreground">
                    {t('assistant.emptyTitle')}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {t('assistant.emptyDescription')}
                  </p>
                </div>
                <div className="flex flex-col gap-2">
                  {starters.map((prompt) => (
                    <Button
                      key={prompt}
                      type="button"
                      variant="outline"
                      disabled={busy || blocked}
                      className="h-auto justify-start py-2 text-start font-normal whitespace-normal"
                      onClick={() => onSend(prompt)}
                    >
                      {prompt}
                    </Button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((message, index) => {
                const isLast = index === messages.length - 1;
                const persistedRow =
                  activeThread?.id === activeThreadId
                    ? activeThread.messages[index]
                    : undefined;
                const rewindTargetId = UUID_RE.test(message.id)
                  ? message.id
                  : persistedRow?.role === message.role
                    ? persistedRow.id
                    : undefined;
                const canRewind =
                  !isLast &&
                  !busy &&
                  activeThreadId !== null &&
                  message.role === 'assistant' &&
                  Boolean(rewindTargetId);

                return (
                  <MessageScrollerItem
                    key={message.id}
                    messageId={message.id}
                    className="motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200"
                  >
                    <ChatMessageRow
                      message={message}
                      streaming={status === 'streaming' && isLast}
                      isLatest={isLast}
                      busy={busy}
                      onAnswer={(answer) => onSend(answer)}
                      onActionsDecided={onActionsDecided}
                    />
                    {canRewind && rewindTargetId && (
                      <CheckpointMarker
                        disabled={rewinding}
                        onRewind={() => onRewind(rewindTargetId)}
                      />
                    )}
                  </MessageScrollerItem>
                );
              })
            )}

            {status === 'submitted' && (
              <MessageScrollerItem className="motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200">
                <Trace role="status">
                  <TraceLine status="running">
                    <TraceIcon>
                      <SparklesIcon className="motion-safe:animate-pulse" />
                    </TraceIcon>
                    <TraceTitle>{t('assistant.thinking')}</TraceTitle>
                  </TraceLine>
                </Trace>
              </MessageScrollerItem>
            )}

            {errorText && (
              <MessageScrollerItem>
                <Alert variant="destructive" role="alert">
                  <CircleAlertIcon />
                  <AlertDescription>{errorText}</AlertDescription>
                </Alert>
              </MessageScrollerItem>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}
