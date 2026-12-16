import { useChat } from '@ai-sdk/react';
import {
  DefaultChatTransport,
  getToolName,
  isToolUIPart,
  type UIMessage,
} from 'ai';
import { isApiError } from '@nestjs-monorepo/api-client';
import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import { Bubble, BubbleContent } from '@nestjs-monorepo/ui/components/bubble';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
} from '@nestjs-monorepo/ui/components/card';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from '@nestjs-monorepo/ui/components/code-block';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '@nestjs-monorepo/ui/components/input-group';
import {
  Message,
  MessageContent,
  MessageFooter,
} from '@nestjs-monorepo/ui/components/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@nestjs-monorepo/ui/components/message-scroller';
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@nestjs-monorepo/ui/components/popover';
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from '@nestjs-monorepo/ui/components/questionnaire';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@nestjs-monorepo/ui/components/sheet';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@nestjs-monorepo/ui/components/trace';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BrainIcon,
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  HistoryIcon,
  MessageCircleQuestionIcon,
  PlusIcon,
  SendHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Streamdown,
  type Components as StreamdownComponents,
} from 'streamdown';
import { i18n } from '@/i18n';
import 'streamdown/styles.css';
import { useMe } from '@/lib/features';
import {
  aiKeys,
  aiThreadQuery,
  aiThreadsQuery,
  createAiThread,
  deleteAiThread,
  type AiThreadDetail,
} from './api';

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

function formatToolLabel(name: string): string {
  return name.replaceAll('_', ' ');
}

function formatToolOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

interface AskUserOption {
  id: string;
  label: string;
  description?: string;
}

interface AskUserQuestion {
  id: string;
  prompt: string;
  description?: string;
  multiple?: boolean;
  allowCustom?: boolean;
  options: AskUserOption[];
}

function parseAskUserQuestions(value: unknown): AskUserQuestion[] | null {
  if (!value || typeof value !== 'object') return null;
  const raw = (value as { questions?: unknown }).questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: AskUserQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const q = item as Record<string, unknown>;
    if (
      typeof q.id !== 'string' ||
      typeof q.prompt !== 'string' ||
      !Array.isArray(q.options) ||
      q.options.length < 2
    ) {
      return null;
    }
    const options: AskUserOption[] = [];
    for (const opt of q.options) {
      if (!opt || typeof opt !== 'object') return null;
      const o = opt as Record<string, unknown>;
      if (typeof o.id !== 'string' || typeof o.label !== 'string') return null;
      options.push({
        id: o.id,
        label: o.label,
        ...(typeof o.description === 'string' && o.description
          ? { description: o.description }
          : {}),
      });
    }
    questions.push({
      id: q.id,
      prompt: q.prompt,
      ...(typeof q.description === 'string' && q.description
        ? { description: q.description }
        : {}),
      multiple: q.multiple === true,
      allowCustom: q.allowCustom !== false,
      options,
    });
  }
  return questions;
}

type ToolPart = Extract<
  UIMessage['parts'][number],
  { state: string; toolCallId: string }
>;

type ReasoningPart = Extract<UIMessage['parts'][number], { type: 'reasoning' }>;

type TraceEntry =
  | { kind: 'tool'; key: string; part: ToolPart }
  | { kind: 'reasoning'; key: string; part: ReasoningPart };

type GroupedPart =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'trace'; key: string; entries: TraceEntry[] }
  | { kind: 'questionnaire'; key: string; questions: AskUserQuestion[] };

/**
 * Groups consecutive assistant activity parts (reasoning and tool calls) into a
 * single `Trace` run, breaking whenever a text part or interactive `ask_user`
 * questionnaire appears (following shadcn AI Elements composition).
 */
function groupMessageParts(parts: UIMessage['parts']): GroupedPart[] {
  const groups: GroupedPart[] = [];
  const pushTrace = (entry: TraceEntry, key: string) => {
    const prev = groups.at(-1);
    if (prev && prev.kind === 'trace') {
      prev.entries.push(entry);
    } else {
      groups.push({ kind: 'trace', key, entries: [entry] });
    }
  };

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type === 'text') {
      if (!part.text) continue;
      groups.push({ kind: 'text', key: `text-${i}`, text: part.text });
      continue;
    }
    if (part.type === 'reasoning') {
      pushTrace(
        { kind: 'reasoning', key: `reasoning-${i}`, part },
        `trace-${i}`,
      );
      continue;
    }
    if (isToolUIPart(part)) {
      const toolPart = part as unknown as ToolPart;
      if (
        getToolName(part) === 'ask_user' &&
        toolPart.state === 'output-available' &&
        'output' in toolPart
      ) {
        const questions = parseAskUserQuestions(toolPart.output);
        if (questions) {
          groups.push({
            kind: 'questionnaire',
            key: toolPart.toolCallId,
            questions,
          });
          continue;
        }
      }
      pushTrace(
        { kind: 'tool', key: toolPart.toolCallId, part: toolPart },
        `trace-${i}`,
      );
    }
  }
  return groups;
}

function AskUserQuestionnaire({
  questions,
  interactive,
  disabled,
  onAnswer,
}: {
  questions: AskUserQuestion[];
  interactive: boolean;
  disabled: boolean;
  onAnswer: (answer: string) => void;
}) {
  const { t } = useTranslation('ai');

  if (!interactive) {
    return (
      <Trace>
        {questions.map((q) => (
          <TraceLine key={q.id}>
            <TraceIcon>
              <MessageCircleQuestionIcon />
            </TraceIcon>
            <TraceTitle>
              {t('assistant.questionnaire.asked', { prompt: q.prompt })}
            </TraceTitle>
          </TraceLine>
        ))}
      </Trace>
    );
  }

  const items = questions.map((q) => ({
    name: q.id,
    required: true,
    choices: q.options.map((opt) => ({ value: opt.id })),
  }));

  return (
    <Card size="sm" className="w-full">
      <Questionnaire
        defaultItem={questions[0]!.id}
        items={items}
        shortcuts="numbers"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled) return;
          const formData = new FormData(event.currentTarget);
          const lines: string[] = [];
          for (const q of questions) {
            const labelById = new Map(q.options.map((o) => [o.id, o.label]));
            const chosen = formData
              .getAll(q.id)
              .map((v) => (typeof v === 'string' ? v.trim() : ''))
              .filter(Boolean)
              .map((v) => labelById.get(v) ?? v);
            if (chosen.length === 0) continue;
            const joined = chosen.join(', ');
            lines.push(
              questions.length === 1 ? joined : `${q.prompt}: ${joined}`,
            );
          }
          const response = lines.join('\n').trim();
          if (response) {
            onAnswer(response);
          }
        }}
      >
        <CardContent className="flex flex-col gap-3 pt-4">
          {questions.length > 1 && <QuestionnaireProgress />}
          {questions.map((q) => (
            <QuestionnaireItem
              key={q.id}
              name={q.id}
              multiple={q.multiple}
              required
              disabled={disabled}
            >
              <QuestionnaireTitle>{q.prompt}</QuestionnaireTitle>
              {q.description && (
                <QuestionnaireDescription>
                  {q.description}
                </QuestionnaireDescription>
              )}
              <QuestionnaireChoices>
                {q.options.map((opt) => (
                  <QuestionnaireChoice key={opt.id} value={opt.id}>
                    <span className="font-medium">{opt.label}</span>
                    {opt.description && (
                      <QuestionnaireChoiceDescription>
                        {opt.description}
                      </QuestionnaireChoiceDescription>
                    )}
                  </QuestionnaireChoice>
                ))}
                {q.allowCustom && (
                  <QuestionnaireInput
                    aria-label={t('assistant.questionnaire.otherPlaceholder')}
                    placeholder={t('assistant.questionnaire.otherPlaceholder')}
                  />
                )}
              </QuestionnaireChoices>
              <QuestionnaireError />
            </QuestionnaireItem>
          ))}
        </CardContent>
        <CardFooter>
          <QuestionnaireActions>
            {questions.length > 1 && (
              <QuestionnairePrevious size="sm">
                {t('assistant.questionnaire.previous')}
              </QuestionnairePrevious>
            )}
            {questions.length > 1 && (
              <QuestionnaireSkip size="sm">
                {t('assistant.questionnaire.skip')}
              </QuestionnaireSkip>
            )}
            {questions.length > 1 && (
              <QuestionnaireNext size="sm">
                {t('assistant.questionnaire.next')}
              </QuestionnaireNext>
            )}
            <QuestionnaireSubmit size="sm" disabled={disabled}>
              {t('assistant.questionnaire.submit')}
            </QuestionnaireSubmit>
          </QuestionnaireActions>
        </CardFooter>
      </Questionnaire>
    </Card>
  );
}

function ReasoningTraceRow({ part }: { part: ReasoningPart }) {
  const { t } = useTranslation('ai');
  const running = part.state === 'streaming';
  const text = part.text.trim();

  const line = (
    <TraceLine status={running ? 'running' : undefined}>
      <TraceIcon>
        <BrainIcon />
      </TraceIcon>
      <TraceTitle>
        {running ? t('assistant.thinking') : t('assistant.thought')}
      </TraceTitle>
    </TraceLine>
  );

  if (!text) {
    return running ? line : null;
  }

  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="text-xs whitespace-pre-wrap">
        {text}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function ToolTraceRow({ part }: { part: ToolPart }) {
  const { t } = useTranslation('ai');
  const label = formatToolLabel(getToolName(part as never));
  const running =
    part.state === 'input-streaming' || part.state === 'input-available';
  const isError = part.state === 'output-error';
  const hasOutput =
    part.state === 'output-available' || part.state === 'output-error';

  const line = (
    <TraceLine status={running ? 'running' : isError ? 'error' : undefined}>
      <TraceIcon>
        <WrenchIcon />
      </TraceIcon>
      <TraceTitle>
        {running
          ? t('assistant.toolRunning', { name: label })
          : isError
            ? t('assistant.toolFailed', { name: label })
            : t('assistant.toolDone', { name: label })}
      </TraceTitle>
    </TraceLine>
  );

  if (!hasOutput) {
    return line;
  }

  const rawOutput = isError
    ? 'errorText' in part
      ? part.errorText
      : ''
    : 'output' in part
      ? part.output
      : '';
  const outputText = formatToolOutput(rawOutput);

  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <CodeBlock size="sm" variant={isError ? 'destructive' : 'default'}>
          <CodeBlockActions>
            <CodeBlockCopyButton value={outputText} />
          </CodeBlockActions>
          <CodeBlockContent wrap className="max-h-64">
            {outputText}
          </CodeBlockContent>
        </CodeBlock>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function FencedCodeBlock({
  code,
  language,
}: {
  code: string;
  language: string;
}) {
  return (
    <CodeBlock className="my-2">
      {language ? (
        <CodeBlockHeader>
          <CodeBlockTitle>{language}</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={code} />
          </CodeBlockActions>
        </CodeBlockHeader>
      ) : (
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} />
        </CodeBlockActions>
      )}
      <CodeBlockContent wrap className="max-h-72">
        {code}
      </CodeBlockContent>
    </CodeBlock>
  );
}

const streamdownComponents: StreamdownComponents = {
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children, node: _node, ...rest }) {
    const raw = String(children).replace(/\n$/, '');
    const langMatch = /language-([^\s]+)/.exec(className ?? '');
    const isBlock = Boolean(langMatch) || raw.includes('\n');
    if (!isBlock) {
      return (
        <code
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]"
          {...rest}
        >
          {children}
        </code>
      );
    }
    return <FencedCodeBlock code={raw} language={langMatch?.[1] ?? ''} />;
  },
};

function AssistantMarkdown({
  text,
  streaming,
}: {
  text: string;
  streaming: boolean;
}) {
  return (
    <Streamdown
      isAnimating={streaming}
      components={streamdownComponents}
      className="flex flex-col gap-2 text-sm leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
    >
      {text}
    </Streamdown>
  );
}

function CopyMessageButton({ text }: { text: string }) {
  const { t } = useTranslation('ai');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={copied ? t('assistant.copied') : t('assistant.copy')}
      onClick={() => {
        navigator.clipboard
          ?.writeText(text)
          .then(() => setCopied(true))
          .catch(() => {});
      }}
    >
      {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
    </Button>
  );
}

function ChatMessageRow({
  message,
  streaming,
  isLatest,
  busy,
  onAnswer,
}: {
  message: UIMessage;
  streaming: boolean;
  isLatest: boolean;
  busy: boolean;
  onAnswer: (answer: string) => void;
}) {
  const { t } = useTranslation('ai');
  const isUser = message.role === 'user';

  if (isUser) {
    const text = message.parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    return (
      <Message align="end">
        <MessageContent>
          <Bubble variant="default" align="end">
            <BubbleContent className="whitespace-pre-wrap">
              {text}
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    );
  }

  const groups = groupMessageParts(message.parts);
  const fullText = groups
    .filter(
      (g): g is Extract<GroupedPart, { kind: 'text' }> => g.kind === 'text',
    )
    .map((g) => g.text)
    .join('\n\n');
  const lastGroup = groups.at(-1);
  const hasActiveTrace =
    lastGroup?.kind === 'trace' &&
    lastGroup.entries.some(
      (entry) =>
        (entry.kind === 'reasoning' && entry.part.state === 'streaming') ||
        (entry.kind === 'tool' &&
          (entry.part.state === 'input-streaming' ||
            entry.part.state === 'input-available')),
    );
  // Show a live activity row while streaming between a finished tool call and the next step's output.
  const waitingBetweenSteps =
    streaming &&
    !hasActiveTrace &&
    lastGroup?.kind !== 'text' &&
    lastGroup?.kind !== 'questionnaire';

  if (groups.length === 0 && !waitingBetweenSteps) return null;

  return (
    <Message align="start">
      <MessageContent>
        {groups.map((group) =>
          group.kind === 'trace' ? (
            <Trace key={group.key}>
              {group.entries.map((entry) =>
                entry.kind === 'reasoning' ? (
                  <ReasoningTraceRow key={entry.key} part={entry.part} />
                ) : (
                  <ToolTraceRow key={entry.key} part={entry.part} />
                ),
              )}
            </Trace>
          ) : group.kind === 'questionnaire' ? (
            <AskUserQuestionnaire
              key={group.key}
              questions={group.questions}
              interactive={isLatest && !streaming}
              disabled={busy}
              onAnswer={onAnswer}
            />
          ) : (
            <Bubble key={group.key} variant="ghost" align="start">
              <BubbleContent>
                <AssistantMarkdown text={group.text} streaming={streaming} />
              </BubbleContent>
            </Bubble>
          ),
        )}
        {waitingBetweenSteps && (
          <Trace role="status">
            <TraceLine status="running">
              <TraceIcon>
                <SparklesIcon />
              </TraceIcon>
              <TraceTitle>{t('assistant.thinking')}</TraceTitle>
            </TraceLine>
          </Trace>
        )}
        {!streaming && fullText && (
          <MessageFooter>
            <CopyMessageButton text={fullText} />
          </MessageFooter>
        )}
      </MessageContent>
    </Message>
  );
}

function toUiMessages(messages: AiThreadDetail['messages']): UIMessage[] {
  return messages.map((msg) => ({
    id: msg.id,
    role: msg.role,
    parts: msg.parts as UIMessage['parts'],
  }));
}

/**
 * Lazy-loaded slide-over drawer for the permission-aware In-App AI Assistant
 * (`POST /v1/ai/chat`, `/v1/ai/threads`), composed with shadcn AI Elements
 * primitives (`MessageScroller`, `Message`, `Bubble`, `Trace`, `CodeBlock`,
 * `InputGroup`).
 */
export default function AiAssistantDrawer(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('ai');
  const queryClient = useQueryClient();
  const tenantId = useMe()?.tenant?.id;
  const [input, setInput] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [creatingThread, setCreatingThread] = useState(false);
  const [localError, setLocalError] = useState<unknown>(null);

  const threadIdRef = useRef<string | null>(null);
  const hydratedThreadRef = useRef<string | null>(null);

  const threadsQuery = useQuery({
    ...aiThreadsQuery,
    enabled: props.open,
    meta: { errorToast: false },
  });

  const activeThreadQuery = useQuery({
    ...aiThreadQuery(activeThreadId ?? ''),
    enabled:
      props.open &&
      activeThreadId !== null &&
      hydratedThreadRef.current !== activeThreadId,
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
              ...(threadId && { threadId }),
              messages: threadId ? messages.slice(-1) : messages,
            },
          };
        },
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
  } = useChat({
    transport,
    onFinish: () => {
      void queryClient.invalidateQueries({ queryKey: aiKeys.threads() });
      if (threadIdRef.current) {
        void queryClient.invalidateQueries({
          queryKey: aiKeys.thread(threadIdRef.current),
        });
      }
    },
  });

  const busy =
    creatingThread || status === 'submitted' || status === 'streaming';

  const startNewChat = () => {
    void stop();
    threadIdRef.current = null;
    hydratedThreadRef.current = null;
    setActiveThreadId(null);
    setMessages([]);
    setLocalError(null);
    clearError();
  };

  const selectThread = (id: string) => {
    setHistoryOpen(false);
    if (id === activeThreadId) return;
    void stop();
    threadIdRef.current = id;
    hydratedThreadRef.current = null;
    setActiveThreadId(id);
    setMessages([]);
    setLocalError(null);
    clearError();
  };

  // Hydrate messages when a saved thread finishes loading from Postgres.
  useEffect(() => {
    const data = activeThreadQuery.data;
    if (!data || data.id !== activeThreadId) return;
    if (hydratedThreadRef.current === data.id) return;
    hydratedThreadRef.current = data.id;
    setMessages(toUiMessages(data.messages));
  }, [activeThreadQuery.data, activeThreadId, setMessages]);

  // Switching tenants clears active thread state so prior tenant context never rides across tenants.
  const lastTenant = useRef(tenantId);
  useEffect(() => {
    if (lastTenant.current !== tenantId) {
      lastTenant.current = tenantId;
      void stop();
      threadIdRef.current = null;
      hydratedThreadRef.current = null;
      setActiveThreadId(null);
      setMessages([]);
      setLocalError(null);
      clearError();
      void queryClient.invalidateQueries({ queryKey: aiKeys.threads() });
    }
  }, [tenantId, stop, setMessages, clearError, queryClient]);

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

  const submit = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy || blocked) return;
    setLocalError(null);
    clearError();
    if (!threadIdRef.current) {
      setCreatingThread(true);
      try {
        const created = await createAiThread();
        threadIdRef.current = created.id;
        hydratedThreadRef.current = created.id;
        setActiveThreadId(created.id);
      } catch (err) {
        setLocalError(err);
        return;
      } finally {
        setCreatingThread(false);
      }
    }
    setInput('');
    void sendMessage({ text: trimmed });
  };

  const starters = [
    t('assistant.starters.permissions'),
    t('assistant.starters.setup'),
    t('assistant.starters.workspace'),
  ];

  const threads = threadsQuery.data?.items ?? [];
  const loadingThread =
    activeThreadId !== null &&
    hydratedThreadRef.current !== activeThreadId &&
    activeThreadQuery.isLoading;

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
            <div className="flex items-center gap-1">
              <Popover open={historyOpen} onOpenChange={setHistoryOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t('assistant.history')}
                    />
                  }
                >
                  <HistoryIcon data-icon="inline-start" aria-hidden />
                  {t('assistant.history')}
                </PopoverTrigger>
                <PopoverContent align="end" className="w-80 p-2">
                  <PopoverHeader className="px-2 py-1">
                    <PopoverTitle>{t('assistant.historyTitle')}</PopoverTitle>
                  </PopoverHeader>
                  {threadsQuery.isLoading ? (
                    <div className="flex flex-col gap-1.5 p-2">
                      <Skeleton className="h-8 w-full" />
                      <Skeleton className="h-8 w-full" />
                    </div>
                  ) : threads.length === 0 ? (
                    <p className="px-2 py-3 text-xs text-muted-foreground">
                      {t('assistant.noThreads')}
                    </p>
                  ) : (
                    <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
                      {threads.map((thread) => {
                        const isActive = thread.id === activeThreadId;
                        const label = thread.title || t('assistant.untitled');
                        return (
                          <div
                            key={thread.id}
                            className="flex items-center gap-1 rounded-md hover:bg-muted"
                          >
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-8 min-w-0 flex-1 justify-start font-normal"
                              onClick={() => selectThread(thread.id)}
                            >
                              {isActive && (
                                <CheckIcon
                                  data-icon="inline-start"
                                  aria-hidden
                                />
                              )}
                              <span className="truncate">{label}</span>
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`${t('assistant.deleteThread')}: ${label}`}
                              disabled={deleteThreadMutation.isPending}
                              onClick={() =>
                                deleteThreadMutation.mutate(thread.id)
                              }
                            >
                              <Trash2Icon aria-hidden />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </PopoverContent>
              </Popover>

              {(messages.length > 0 || activeThreadId !== null) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={startNewChat}
                >
                  <PlusIcon data-icon="inline-start" aria-hidden />
                  {t('assistant.clear')}
                </Button>
              )}
            </div>
          </div>
          <SheetDescription>{t('assistant.description')}</SheetDescription>
        </SheetHeader>

        <MessageScrollerProvider
          key={activeThreadId ?? 'new'}
          autoScroll
          defaultScrollPosition="end"
        >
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
                          onClick={() => void submit(prompt)}
                        >
                          {prompt}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : (
                  messages.map((message, index) => (
                    <MessageScrollerItem
                      key={message.id}
                      messageId={message.id}
                    >
                      <ChatMessageRow
                        message={message}
                        streaming={
                          status === 'streaming' &&
                          index === messages.length - 1
                        }
                        isLatest={index === messages.length - 1}
                        busy={busy}
                        onAnswer={(answer) => void submit(answer)}
                      />
                    </MessageScrollerItem>
                  ))
                )}

                {status === 'submitted' && (
                  <MessageScrollerItem>
                    <Trace role="status">
                      <TraceLine status="running">
                        <TraceIcon>
                          <SparklesIcon />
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

        <form
          className="flex flex-col gap-2 border-t p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(input);
          }}
        >
          <InputGroup>
            <InputGroupTextarea
              aria-label={t('assistant.inputLabel')}
              placeholder={t('assistant.placeholder')}
              value={input}
              disabled={busy || blocked}
              rows={2}
              className="min-h-11 max-h-36"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void submit(input);
                }
              }}
            />
            <InputGroupAddon align="block-end" className="justify-between">
              <span className="text-xs text-muted-foreground">
                {t('result.notice')}
              </span>
              {busy ? (
                <InputGroupButton
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t('assistant.stop')}
                  onClick={() => void stop()}
                >
                  <SquareIcon aria-hidden />
                </InputGroupButton>
              ) : (
                <InputGroupButton
                  type="submit"
                  variant="default"
                  size="icon-sm"
                  disabled={!input.trim() || blocked}
                  aria-label={t('assistant.send')}
                >
                  <SendHorizontalIcon aria-hidden />
                </InputGroupButton>
              )}
            </InputGroupAddon>
          </InputGroup>
        </form>
      </SheetContent>
    </Sheet>
  );
}
