import { getToolName, isToolUIPart, type UIMessage } from 'ai';
import { Bubble, BubbleContent } from '@nestjs-monorepo/ui/components/bubble';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Message,
  MessageContent,
  MessageFooter,
} from '@nestjs-monorepo/ui/components/message';
import {
  Trace,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@nestjs-monorepo/ui/components/trace';
import { CheckIcon, CopyIcon, SparklesIcon } from 'lucide-react';
import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AskUserQuestionnaire,
  parseAskUserQuestions,
  type AskUserQuestion,
} from './ai-ask-user';
import {
  ApproveAllButton,
  ConfirmationActionCard,
  MessageAttachments,
  parseProposedAction,
  SourcesTrace,
  type ProposedActionPart,
  type SourceUrlItem,
} from './ai-assistant-elements';
import { AssistantMarkdown } from './ai-markdown';
import {
  ReasoningTraceRow,
  ToolTraceRow,
  type ReasoningPart,
  type ToolPart,
} from './ai-trace-rows';
import type { AiAction } from './api';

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

export function ChatMessageRow({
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
                  <ReasoningTraceRow
                    key={entry.key}
                    part={entry.part}
                    streaming={streaming}
                  />
                ) : (
                  <ToolTraceRow
                    key={entry.key}
                    part={entry.part}
                    streaming={streaming}
                  />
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
