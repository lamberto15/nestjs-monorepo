import { useChat } from '@ai-sdk/react';
import {
  DefaultChatTransport,
  isToolUIPart,
  getToolName,
  type UIMessage,
} from 'ai';
import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Badge } from '@nestjs-monorepo/ui/components/badge';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@nestjs-monorepo/ui/components/sheet';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { Textarea } from '@nestjs-monorepo/ui/components/textarea';
import {
  CircleAlertIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  WrenchIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import { i18n } from '@/i18n';
import { useMe } from '@/lib/features';

interface ProblemBody {
  code?: string;
  detail?: string;
  message?: string;
}

/** Extracts an API Problem Details error code from a `useChat` transport error. */
function parseChatError(error: Error | undefined): {
  code?: string;
  detail?: string;
} {
  if (!error) return {};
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

function formatToolLabel(name: string): string {
  return name.replaceAll('_', ' ');
}

function MessageBubble({ message }: { message: UIMessage }) {
  const { t } = useTranslation('ai');
  const isUser = message.role === 'user';

  return (
    <div
      className={
        isUser ? 'flex justify-end' : 'flex flex-col items-start gap-1.5'
      }
    >
      <div
        className={
          isUser
            ? 'max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm whitespace-pre-wrap text-primary-foreground'
            : 'max-w-[92%] space-y-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm text-foreground'
        }
      >
        {message.parts.map((part, index) => {
          if (part.type === 'text') {
            if (!part.text) return null;
            return isUser ? (
              <p key={index} className="whitespace-pre-wrap">
                {part.text}
              </p>
            ) : (
              <div
                key={index}
                className="prose prose-sm max-w-none dark:prose-invert [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
              >
                <Markdown remarkPlugins={[remarkBreaks]}>{part.text}</Markdown>
              </div>
            );
          }
          if (isToolUIPart(part)) {
            const label = formatToolLabel(getToolName(part));
            const running =
              part.state === 'input-streaming' ||
              part.state === 'input-available';
            return (
              <div key={index} className="flex items-center gap-1.5">
                <Badge variant="secondary" className="gap-1 font-normal">
                  {running ? (
                    <Spinner className="size-3" />
                  ) : (
                    <WrenchIcon className="size-3" />
                  )}
                  {running
                    ? t('assistant.toolRunning', { name: label })
                    : t('assistant.toolDone', { name: label })}
                </Badge>
              </div>
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}

/**
 * Lazy-loaded slide-over drawer for the permission-aware In-App AI Assistant
 * (`POST /v1/ai/chat`). Ephemeral conversation state lives only in memory while
 * mounted, resetting automatically if the active tenant changes.
 */
export default function AiAssistantDrawer(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('ai');
  const tenantId = useMe()?.tenant?.id;
  const [input, setInput] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: `${globalThis.location?.origin ?? ''}/v1/ai/chat`,
        credentials: 'include',
        headers: () => ({ 'Accept-Language': i18n.language }),
      }),
    [],
  );

  const {
    messages,
    sendMessage,
    stop,
    setMessages,
    status,
    error,
    clearError,
  } = useChat({ transport });

  const busy = status === 'submitted' || status === 'streaming';

  // Switching tenants clears ephemeral messages so prior tenant context never rides into another tenant.
  const lastTenant = useRef(tenantId);
  useEffect(() => {
    if (lastTenant.current !== tenantId) {
      lastTenant.current = tenantId;
      void stop();
      setMessages([]);
      clearError();
    }
  }, [tenantId, stop, setMessages, clearError]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [messages.length, status]);

  const parsedError = parseChatError(error);
  const errorText = error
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

  const submit = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy || blocked) return;
    clearError();
    void sendMessage({ text: trimmed });
    setInput('');
  };

  const starters = [
    t('assistant.starters.permissions'),
    t('assistant.starters.setup'),
    t('assistant.starters.workspace'),
  ];

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side={i18n.dir() === 'rtl' ? 'left' : 'right'}
        className="flex w-full flex-col gap-0 p-0 sm:max-w-lg"
      >
        <SheetHeader className="border-b pe-12">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-2">
              <SparklesIcon className="size-4" aria-hidden />
              {t('assistant.title')}
            </SheetTitle>
            {messages.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  void stop();
                  setMessages([]);
                  clearError();
                }}
              >
                <RotateCcwIcon className="size-3.5" aria-hidden />
                {t('assistant.clear')}
              </Button>
            )}
          </div>
          <SheetDescription>{t('assistant.description')}</SheetDescription>
        </SheetHeader>

        <div
          role="log"
          aria-live="polite"
          aria-label={t('assistant.title')}
          className="flex flex-1 flex-col gap-3 overflow-y-auto p-4"
        >
          {messages.length === 0 ? (
            <div className="my-auto flex flex-col gap-3">
              <div className="space-y-1">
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
                    onClick={() => submit(prompt)}
                  >
                    {prompt}
                  </Button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((message) => (
              <MessageBubble key={message.id} message={message} />
            ))
          )}

          {status === 'submitted' && (
            <p
              role="status"
              className="flex items-center gap-2 text-xs text-muted-foreground"
            >
              <Spinner className="size-3.5" />
              {t('assistant.thinking')}
            </p>
          )}

          {errorText && (
            <Alert variant="destructive" role="alert">
              <CircleAlertIcon />
              <AlertDescription>{errorText}</AlertDescription>
            </Alert>
          )}
          <div ref={endRef} />
        </div>

        <form
          className="flex flex-col gap-2 border-t p-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit(input);
          }}
        >
          <div className="flex items-end gap-2">
            <Textarea
              aria-label={t('assistant.inputLabel')}
              placeholder={t('assistant.placeholder')}
              value={input}
              disabled={busy || blocked}
              rows={2}
              className="min-h-11 max-h-36 resize-none"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  submit(input);
                }
              }}
            />
            {busy ? (
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t('assistant.stop')}
                onClick={() => void stop()}
              >
                <SquareIcon className="size-4" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon"
                disabled={!input.trim() || blocked}
                aria-label={t('assistant.send')}
              >
                <SendHorizontalIcon className="size-4" />
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('result.notice')}</p>
        </form>
      </SheetContent>
    </Sheet>
  );
}
