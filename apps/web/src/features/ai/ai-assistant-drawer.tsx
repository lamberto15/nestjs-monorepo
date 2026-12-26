import { type FileUIPart } from 'ai';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@nestjs-monorepo/ui/components/sheet';
import { useQuery } from '@tanstack/react-query';
import {
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  SparklesIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/i18n';
import { UsageHoverCard } from './ai-assistant-elements';
import { AiComposer } from './ai-composer';
import { AiMessageList } from './ai-message-list';
import { AiThreadHistory } from './ai-thread-history';
import { aiUsageQuery } from './api';
import { useAiChat } from './use-ai-chat';
import { useAiThreads } from './use-ai-threads';
import { useAttachments } from './use-attachments';
import { useDecisionFollowUp } from './use-decision-follow-up';
import { useInputFocus } from './use-input-focus';

/**
 * Lazy-loaded slide-over drawer for the permission-aware In-App AI Assistant
 * (`POST /v1/ai/chat`, `/v1/ai/threads`, `/v1/ai/usage`, `/v1/ai/actions`),
 * composed with the full shadcn AI Elements suite (`MessageScroller`,
 * `Message`, `Bubble`, `Trace`, `CodeBlock`, `Questionnaire`, `Attachment`,
 * `Marker`, `Item`, `HoverCard`, `Progress`, `DropdownMenu`, `InputGroup`).
 */
export default function AiAssistantDrawer(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('ai');
  const [input, setInput] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [scrollTrigger, setScrollTrigger] = useState(0);

  const usageQuery = useQuery({
    ...aiUsageQuery,
    enabled: props.open,
    meta: { errorToast: false },
  });

  const chat = useAiChat();
  const attachments = useAttachments({
    maxBytes: usageQuery.data?.maxFileBytes,
    onError: chat.setLocalError,
  });
  // The callbacks name hooks declared below: they only run after a render.
  const threads = useAiThreads({
    open: props.open,
    chat,
    onReset: () => {
      attachments.clear();
      followUp.clear();
    },
    onNewChat: () => focus.requestFocusInput(),
  });

  const busy =
    threads.creating ||
    threads.rewinding ||
    chat.status === 'submitted' ||
    chat.status === 'streaming';
  const { blocked } = chat;

  const focus = useInputFocus({
    open: props.open,
    historyOpen,
    busy,
    blocked,
  });

  const selectThread = (id: string) => {
    setHistoryOpen(false);
    if (id !== threads.activeThreadId) threads.show(id);
    focus.requestFocusInput();
  };

  const submit = async (text: string) => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.items.length === 0) || busy || blocked) return;
    chat.setLocalError(null);
    chat.clearError();
    if (!chat.threadIdRef.current && !(await threads.createThread())) return;
    const files: FileUIPart[] = attachments.items.map((a) => ({
      type: 'file',
      mediaType: a.mediaType,
      filename: a.filename,
      url: a.url,
    }));
    setInput('');
    attachments.clear();
    setScrollTrigger((n) => n + 1);
    if (files.length > 0) {
      void chat.sendMessage({ text: trimmed, files });
    } else {
      void chat.sendMessage({ text: trimmed });
    }
  };

  const followUp = useDecisionFollowUp({ busy, submit });

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side={i18n.dir() === 'rtl' ? 'left' : 'right'}
        initialFocus={focus.inputRef}
        className={
          expanded
            ? 'flex flex-col gap-0 p-0 transition-all duration-300 ease-out data-[side=left]:w-full data-[side=left]:sm:max-w-4xl data-[side=right]:w-full data-[side=right]:sm:max-w-4xl'
            : 'flex flex-col gap-0 p-0 transition-all duration-300 ease-out data-[side=left]:w-full data-[side=left]:sm:max-w-xl data-[side=right]:w-full data-[side=right]:sm:max-w-xl'
        }
      >
        <SheetHeader className="border-b pe-12">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-2">
              <SparklesIcon className="size-4" aria-hidden />
              {t('assistant.title')}
            </SheetTitle>
            <div className="flex items-center gap-1">
              <UsageHoverCard
                usage={usageQuery.data}
                threadTokens={threads.threadTokens}
              />

              <AiThreadHistory
                open={historyOpen}
                onOpenChange={setHistoryOpen}
                finalFocus={focus.finalFocus}
                threads={threads.items}
                loading={threads.loading}
                activeThreadId={threads.activeThreadId}
                deleting={threads.deleting}
                onSelect={selectThread}
                onDelete={threads.remove}
              />

              {(chat.messages.length > 0 ||
                threads.activeThreadId !== null) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={threads.startNewChat}
                >
                  <PlusIcon data-icon="inline-start" aria-hidden />
                  {t('assistant.clear')}
                </Button>
              )}

              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="hidden sm:inline-flex"
                aria-pressed={expanded}
                aria-label={
                  expanded ? t('assistant.collapse') : t('assistant.expand')
                }
                title={
                  expanded ? t('assistant.collapse') : t('assistant.expand')
                }
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? (
                  <Minimize2Icon aria-hidden />
                ) : (
                  <Maximize2Icon aria-hidden />
                )}
              </Button>
            </div>
          </div>
          <SheetDescription>{t('assistant.description')}</SheetDescription>
        </SheetHeader>

        <AiMessageList
          scrollerSession={threads.scrollerSession}
          scrollTrigger={scrollTrigger}
          status={chat.status}
          messages={chat.messages}
          loadingThread={threads.loadingThread}
          activeThreadId={threads.activeThreadId}
          activeThread={threads.activeThread}
          busy={busy}
          blocked={blocked}
          errorText={chat.errorText}
          rewinding={threads.rewinding}
          onRewind={threads.rewind}
          onSend={(text) => void submit(text)}
          onActionsDecided={followUp.onActionsDecided}
        />

        <AiComposer
          input={input}
          onInputChange={setInput}
          onSend={() => void submit(input)}
          onStop={() => void chat.stop()}
          inputRef={focus.inputRef}
          attachments={attachments}
          modelTier={chat.modelTier}
          onModelTierChange={chat.changeModelTier}
          models={usageQuery.data?.models}
          busy={busy}
          blocked={blocked}
        />
      </SheetContent>
    </Sheet>
  );
}
