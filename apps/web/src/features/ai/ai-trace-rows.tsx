import { getToolName, type UIMessage } from 'ai';
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from '@nestjs-monorepo/ui/components/code-block';
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@nestjs-monorepo/ui/components/trace';
import { BrainIcon, WrenchIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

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

export type ToolPart = Extract<
  UIMessage['parts'][number],
  { state: string; toolCallId: string }
>;

export type ReasoningPart = Extract<
  UIMessage['parts'][number],
  { type: 'reasoning' }
>;

/** `streaming`: whether its message is still being written (else a stopped part keeps its last state). */
export function ReasoningTraceRow({
  part,
  streaming,
}: {
  part: ReasoningPart;
  streaming: boolean;
}) {
  const { t } = useTranslation('ai');
  const running = streaming && part.state === 'streaming';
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

/** `streaming`: as ReasoningTraceRow's. */
export function ToolTraceRow({
  part,
  streaming,
}: {
  part: ToolPart;
  streaming: boolean;
}) {
  const { t } = useTranslation('ai');
  const label = formatToolLabel(getToolName(part as never));
  const unfinished =
    part.state === 'input-streaming' || part.state === 'input-available';
  const running = streaming && unfinished;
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
          : unfinished
            ? t('assistant.toolStopped', { name: label })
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
