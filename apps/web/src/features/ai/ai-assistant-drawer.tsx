import { useChat } from '@ai-sdk/react';
import {
  DefaultChatTransport,
  getToolName,
  isToolUIPart,
  type FileUIPart,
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
  useMessageScroller,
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
  Maximize2Icon,
  MessageCircleQuestionIcon,
  Minimize2Icon,
  PaperclipIcon,
  PlusIcon,
  SendHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Streamdown,
  type Components as StreamdownComponents,
} from 'streamdown';
import { isSafeUrl } from '@/components/markdown/safe-url';
import { useOnSessionChange } from '@/hooks/use-on-session-change';
import { i18n } from '@/i18n';
import { formatSize } from '@/lib/format-size';
import 'streamdown/styles.css';
import {
  CheckpointMarker,
  ApproveAllButton,
  ConfirmationActionCard,
  MessageAttachments,
  ModelTierPicker,
  parseProposedAction,
  PendingAttachmentsStrip,
  SourcesTrace,
  UsageHoverCard,
  type PendingAttachment,
  type ProposedActionPart,
  type SourceUrlItem,
} from './ai-assistant-elements';
import {
  aiKeys,
  aiThreadQuery,
  aiThreadsQuery,
  aiUsageQuery,
  createAiThread,
  deleteAiThread,
  rewindAiThread,
  type AiAction,
  type AiModelTier,
  type AiThreadDetail,
} from './api';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_ATTACHMENTS = 3;
const ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
]);

function resolveMediaType(file: File): string | null {
  if (file.type && ALLOWED_MIME_TYPES.has(file.type)) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown'))
    return 'text/markdown';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return null;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read'));
    reader.readAsDataURL(file);
  });
}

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
      q.options.length < 1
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
  | { kind: 'questionnaire'; key: string; questions: AskUserQuestion[] }
  | { kind: 'confirmation'; key: string; proposal: ProposedActionPart };

/**
 * Groups consecutive assistant activity parts (reasoning and tool calls) into a
 * single `Trace` run, breaking whenever a text part, interactive `ask_user`
 * questionnaire, or write confirmation card appears (following shadcn AI
 * Elements composition).
 */
function groupMessageParts(parts: UIMessage['parts']): {
  groups: GroupedPart[];
  sources: SourceUrlItem[];
} {
  const groups: GroupedPart[] = [];
  const sources: SourceUrlItem[] = [];
  const seenUrls = new Set<string>();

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
    if (part.type === 'source-url') {
      const src = part as { url?: string; title?: string };
      if (src.url && !seenUrls.has(src.url)) {
        seenUrls.add(src.url);
        sources.push({ url: src.url, title: src.title });
      }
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
      if (toolPart.state === 'output-available' && 'output' in toolPart) {
        if (getToolName(part) === 'ask_user') {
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
        const proposal = parseProposedAction(toolPart.output);
        if (proposal) {
          groups.push({
            kind: 'confirmation',
            key: toolPart.toolCallId,
            proposal,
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
  return { groups, sources };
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

// Model output is untrusted (it may repeat what a record said): no images (a
// remote one tells its host what was read), links like the Markdown viewer's.
const streamdownComponents: StreamdownComponents = {
  img: () => null,
  a({ href, children }) {
    if (!isSafeUrl(href)) return <>{children}</>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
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
      // A model sends ~60 words a second in bursts of several: at Streamdown's
      // defaults (40 ms, 320 ms backlog) a burst lands at once. A word every
      // 30 ms, up to 2 s behind the stream, reads as steady typing.
      animated={{
        animation: 'fadeIn',
        duration: 150,
        sep: 'word',
        stagger: 30,
        maxBacklogMs: 2000,
      }}
      caret="block"
      components={streamdownComponents}
      skipHtml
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
  onActionsDecided,
}: {
  message: UIMessage;
  streaming: boolean;
  isLatest: boolean;
  busy: boolean;
  onAnswer: (answer: string) => void;
  onActionsDecided: (actions: AiAction[]) => void;
}) {
  const { t } = useTranslation('ai');
  const isUser = message.role === 'user';

  if (isUser) {
    const text = message.parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    const files = message.parts
      .filter((p) => p.type === 'file')
      .map((p) => p as { filename?: string; mediaType?: string; url?: string });

    return (
      <Message align="end">
        <MessageContent>
          <MessageAttachments files={files} />
          {text && (
            <Bubble variant="default" align="end">
              <BubbleContent className="whitespace-pre-wrap">
                {text}
              </BubbleContent>
            </Bubble>
          )}
        </MessageContent>
      </Message>
    );
  }

  const { groups, sources } = groupMessageParts(message.parts);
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
    lastGroup?.kind !== 'questionnaire' &&
    lastGroup?.kind !== 'confirmation';

  if (groups.length === 0 && sources.length === 0 && !waitingBetweenSteps) {
    return null;
  }
  const proposals = groups.flatMap((g) =>
    g.kind === 'confirmation' ? [g.proposal] : [],
  );
  const firstConfirmation = groups.find((g) => g.kind === 'confirmation');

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
          ) : group.kind === 'confirmation' ? (
            <Fragment key={group.key}>
              {group === firstConfirmation && !streaming && (
                <ApproveAllButton
                  proposals={proposals}
                  onDecided={onActionsDecided}
                />
              )}
              <ConfirmationActionCard
                proposal={group.proposal}
                onDecided={(action) => onActionsDecided([action])}
              />
            </Fragment>
          ) : (
            <Bubble key={group.key} variant="ghost" align="start">
              <BubbleContent>
                <AssistantMarkdown text={group.text} streaming={streaming} />
              </BubbleContent>
            </Bubble>
          ),
        )}
        <SourcesTrace sources={sources} />
        {waitingBetweenSteps && (
          <Trace role="status">
            <TraceLine status="running">
              <TraceIcon>
                <SparklesIcon className="motion-safe:animate-pulse" />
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
  const queryClient = useQueryClient();
  const [input, setInput] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [hydratedThreadId, setHydratedThreadId] = useState<string | null>(null);
  const [scrollerSession, setScrollerSession] = useState(0);
  const [scrollTrigger, setScrollTrigger] = useState(0);
  const [focusRequest, setFocusRequest] = useState(0);
  const [creatingThread, setCreatingThread] = useState(false);
  const [localError, setLocalError] = useState<unknown>(null);
  const [modelTier, setModelTier] = useState<AiModelTier>('default');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);

  const threadIdRef = useRef<string | null>(null);
  const modelTierRef = useRef<AiModelTier>('default');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusRef = useRef(false);
  // What to tell the model of a decision made while the answer still streams.
  const followUpRef = useRef<string | null>(null);

  const requestFocusInput = () => {
    pendingFocusRef.current = true;
    setFocusRequest((n) => n + 1);
  };

  const usageQuery = useQuery({
    ...aiUsageQuery,
    enabled: props.open,
    meta: { errorToast: false },
  });

  const threadsQuery = useQuery({
    ...aiThreadsQuery,
    enabled: props.open,
    meta: { errorToast: false },
  });

  const activeThreadQuery = useQuery({
    ...aiThreadQuery(activeThreadId ?? ''),
    enabled: props.open && activeThreadId !== null,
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
      void queryClient.invalidateQueries({ queryKey: aiKeys.usage() });
      const tid = threadIdRef.current;
      if (tid) {
        void queryClient.invalidateQueries({ queryKey: aiKeys.thread(tid) });
      }
    },
  });

  const busy =
    creatingThread ||
    rewindMutation.isPending ||
    status === 'submitted' ||
    status === 'streaming';

  const startNewChat = () => {
    void stop();
    threadIdRef.current = null;
    setActiveThreadId(null);
    setHydratedThreadId(null);
    setScrollerSession((n) => n + 1);
    setMessages([]);
    setAttachments([]);
    followUpRef.current = null;
    setLocalError(null);
    clearError();
    requestFocusInput();
  };

  const selectThread = (id: string) => {
    setHistoryOpen(false);
    if (id === activeThreadId) {
      requestFocusInput();
      return;
    }
    void stop();
    threadIdRef.current = id;
    setActiveThreadId(id);
    setHydratedThreadId(null);
    setScrollerSession((n) => n + 1);
    setMessages([]);
    setAttachments([]);
    followUpRef.current = null;
    setLocalError(null);
    clearError();
    requestFocusInput();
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
    void stop();
    threadIdRef.current = null;
    setActiveThreadId(null);
    setHydratedThreadId(null);
    setScrollerSession((n) => n + 1);
    setMessages([]);
    setAttachments([]);
    followUpRef.current = null;
    setLocalError(null);
    clearError();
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

  useEffect(() => {
    if (props.open) {
      pendingFocusRef.current = true;
    }
  }, [props.open]);

  useEffect(() => {
    if (
      !props.open ||
      historyOpen ||
      busy ||
      blocked ||
      !pendingFocusRef.current
    ) {
      return;
    }
    pendingFocusRef.current = false;
    inputRef.current?.focus({ preventScroll: true });
    const timer = window.setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [props.open, focusRequest, historyOpen, busy, blocked]);

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setLocalError(null);
    const next: PendingAttachment[] = [...attachments];
    // Not known yet: the server refuses what is too large.
    const maxBytes = usageQuery.data?.maxFileBytes;
    for (const file of Array.from(fileList)) {
      if (next.length >= MAX_ATTACHMENTS) {
        setLocalError(new Error(t('assistant.attachments.tooMany')));
        break;
      }
      if (
        maxBytes !== undefined &&
        next.reduce((sum, { size }) => sum + size, file.size) > maxBytes
      ) {
        setLocalError(
          new Error(
            t('assistant.attachments.tooLarge', {
              name: file.name,
              max: formatSize(maxBytes, i18n.language),
            }),
          ),
        );
        continue;
      }
      const mediaType = resolveMediaType(file);
      if (!mediaType) {
        setLocalError(
          new Error(
            t('assistant.attachments.unsupported', { name: file.name }),
          ),
        );
        continue;
      }
      const rawUrl = await readFileAsDataUrl(file);
      // Normalize data URL prefix when the browser omitted the MIME type.
      const comma = rawUrl.indexOf(',');
      const url =
        comma > 0
          ? `data:${mediaType};base64,${rawUrl.slice(comma + 1)}`
          : rawUrl;
      next.push({
        id: `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        filename: file.name,
        mediaType,
        size: file.size,
        url,
      });
    }
    setAttachments(next);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const submit = async (text: string) => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || busy || blocked) return;
    setLocalError(null);
    clearError();
    if (!threadIdRef.current) {
      setCreatingThread(true);
      try {
        const created = await createAiThread();
        threadIdRef.current = created.id;
        setActiveThreadId(created.id);
        setHydratedThreadId(created.id);
      } catch (err) {
        setLocalError(err);
        return;
      } finally {
        setCreatingThread(false);
      }
    }
    const files: FileUIPart[] = attachments.map((a) => ({
      type: 'file',
      mediaType: a.mediaType,
      filename: a.filename,
      url: a.url,
    }));
    setInput('');
    setAttachments([]);
    setScrollTrigger((n) => n + 1);
    if (files.length > 0) {
      void sendMessage({ text: trimmed, files });
    } else {
      void sendMessage({ text: trimmed });
    }
  };

  useEffect(() => {
    const text = followUpRef.current;
    if (text === null || busy) return;
    followUpRef.current = null;
    void submit(text);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once the answer ends: `submit` reads the chat as it is then.
  }, [busy]);

  const starters = [
    t('assistant.starters.permissions'),
    t('assistant.starters.setup'),
    t('assistant.starters.workspace'),
  ];

  const threads = threadsQuery.data?.items ?? [];
  const loadingThread =
    activeThreadId !== null &&
    hydratedThreadId !== activeThreadId &&
    activeThreadQuery.isLoading;

  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side={i18n.dir() === 'rtl' ? 'left' : 'right'}
        initialFocus={inputRef}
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
                threadTokens={threadTokens}
              />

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
                <PopoverContent
                  align="end"
                  className="w-80 p-2"
                  finalFocus={() =>
                    pendingFocusRef.current ? inputRef.current : true
                  }
                >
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
                          onClick={() => void submit(prompt)}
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
                      activeThreadQuery.data?.id === activeThreadId
                        ? activeThreadQuery.data.messages[index]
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
                          onAnswer={(answer) => void submit(answer)}
                          onActionsDecided={(actions) => {
                            if (
                              actions.some(
                                (action) =>
                                  action.action === 'api.call' &&
                                  action.status === 'executed',
                              )
                            ) {
                              void queryClient.invalidateQueries({
                                predicate: (q) => {
                                  const head = q.queryKey[0];
                                  return (
                                    head !== 'ai' &&
                                    head !== 'features' &&
                                    head !== 'auth'
                                  );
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
                                      t(
                                        'assistant.confirmation.approvedFollowUp',
                                        { summary: action.summary },
                                      ),
                                    ]
                                  : action.status === 'denied'
                                    ? [
                                        t(
                                          'assistant.confirmation.deniedFollowUp',
                                          { summary: action.summary },
                                        ),
                                      ]
                                    : [],
                              )
                              .join('\n');
                            if (!text) return;
                            if (busy) followUpRef.current = text;
                            else void submit(text);
                          }}
                        />
                        {canRewind && rewindTargetId && (
                          <CheckpointMarker
                            disabled={rewindMutation.isPending}
                            onRewind={() =>
                              rewindMutation.mutate(rewindTargetId)
                            }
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

        <form
          className="flex flex-col gap-2 border-t p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(input);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.txt,.csv,.md,.json"
            onChange={(event) => void handleFilesSelected(event.target.files)}
          />
          <InputGroup>
            <PendingAttachmentsStrip
              attachments={attachments}
              onRemove={(id) =>
                setAttachments((prev) => prev.filter((item) => item.id !== id))
              }
            />
            <InputGroupTextarea
              ref={inputRef}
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
              <div className="flex items-center gap-1">
                <InputGroupButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={
                    busy || blocked || attachments.length >= MAX_ATTACHMENTS
                  }
                  aria-label={t('assistant.attachments.add')}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <PaperclipIcon aria-hidden />
                </InputGroupButton>
                <ModelTierPicker
                  tier={modelTier}
                  onChange={(next) => {
                    modelTierRef.current = next;
                    setModelTier(next);
                  }}
                  models={usageQuery.data?.models}
                  disabled={busy || blocked}
                />
              </div>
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
                  disabled={
                    (!input.trim() && attachments.length === 0) || blocked
                  }
                  aria-label={t('assistant.send')}
                >
                  <SendHorizontalIcon aria-hidden />
                </InputGroupButton>
              )}
            </InputGroupAddon>
          </InputGroup>
          <p className="text-xs text-muted-foreground">{t('result.notice')}</p>
        </form>
      </SheetContent>
    </Sheet>
  );
}
