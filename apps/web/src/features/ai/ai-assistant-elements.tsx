import { isApiError } from '@nestjs-monorepo/api-client';
import { Alert, AlertDescription } from '@nestjs-monorepo/ui/components/alert';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from '@nestjs-monorepo/ui/components/attachment';
import { Badge } from '@nestjs-monorepo/ui/components/badge';
import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  CodeBlock,
  CodeBlockContent,
} from '@nestjs-monorepo/ui/components/code-block';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@nestjs-monorepo/ui/components/dropdown-menu';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@nestjs-monorepo/ui/components/hover-card';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from '@nestjs-monorepo/ui/components/item';
import { Marker, MarkerContent } from '@nestjs-monorepo/ui/components/marker';
import { Progress } from '@nestjs-monorepo/ui/components/progress';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@nestjs-monorepo/ui/components/trace';
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleAlertIcon,
  FileTextIcon,
  GaugeIcon,
  GlobeIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isSafeUrl } from '@/components/markdown/safe-url';
import { useMe } from '@/lib/features';
import {
  aiActionQuery,
  aiKeys,
  approveAiAction,
  denyAiAction,
  type AiAction,
  type AiModelTier,
  type AiUsage,
} from './api';

export interface PendingAttachment {
  id: string;
  filename: string;
  mediaType: string;
  size: number;
  url: string;
}

export interface ProposedActionPart {
  actionId: string;
  action: string;
  summary: string;
  payload: Record<string, unknown>;
  expiresAt?: string;
}

export interface SourceUrlItem {
  url: string;
  title?: string;
}

export function parseProposedAction(value: unknown): ProposedActionPart | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (
    obj.status !== 'approval_required' ||
    typeof obj.actionId !== 'string' ||
    typeof obj.action !== 'string' ||
    typeof obj.summary !== 'string'
  ) {
    return null;
  }
  return {
    actionId: obj.actionId,
    action: obj.action,
    summary: obj.summary,
    payload:
      obj.payload && typeof obj.payload === 'object'
        ? (obj.payload as Record<string, unknown>)
        : {},
    ...(typeof obj.expiresAt === 'string' && { expiresAt: obj.expiresAt }),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCompact(n: number): string {
  return new Intl.NumberFormat(undefined, { notation: 'compact' }).format(n);
}

function formatResetTime(
  iso: string,
  language: string,
  timeZone: string | undefined,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(timeZone && { timeZone }),
  }).format(date);
}

/**
 * Context & daily workspace quota indicator (`HoverCard` + `Progress`,
 * matching shadcn AI Elements `/docs/ai-elements/base/context`).
 */
export function UsageHoverCard({
  usage,
  threadTokens,
}: {
  usage: AiUsage | undefined;
  threadTokens: { input: number; cached: number; output: number };
}) {
  const { t, i18n } = useTranslation('ai');
  const timeZone = useMe()?.user.timezone ?? undefined;
  if (!usage) return null;

  const { used, limit, resetsAt } = usage.quota;
  const resetLabel = formatResetTime(resetsAt, i18n.language, timeZone);
  const pct =
    limit && limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;

  return (
    <HoverCard>
      <HoverCardTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t('assistant.usage.label')}
            className="gap-1.5 text-xs text-muted-foreground tabular-nums"
          />
        }
      >
        <GaugeIcon data-icon="inline-start" aria-hidden />
        {limit !== null ? `${pct}%` : formatCompact(used)}
      </HoverCardTrigger>
      <HoverCardContent align="end" className="flex w-72 flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs font-medium">
            <span>{t('assistant.usage.dailyQuota')}</span>
            <span className="text-muted-foreground tabular-nums">
              {limit !== null ? `${pct}%` : '∞'}
            </span>
          </div>
          {limit !== null && <Progress value={pct} />}
          <p className="text-xs text-muted-foreground tabular-nums">
            {limit !== null
              ? t('assistant.usage.ofLimit', {
                  used: used.toLocaleString(),
                  limit: limit.toLocaleString(),
                })
              : t('assistant.usage.unlimited', { used: used.toLocaleString() })}
          </p>
          {resetLabel && (
            <p className="text-xs text-muted-foreground">
              <time dateTime={resetsAt}>
                {t('assistant.usage.resetsAt', { time: resetLabel })}
              </time>
            </p>
          )}
        </div>

        {(threadTokens.input > 0 || threadTokens.output > 0) && (
          <div className="flex flex-col gap-1 border-t pt-2 text-xs">
            <span className="font-medium">
              {t('assistant.usage.threadTokens')}
            </span>
            <span className="text-muted-foreground tabular-nums">
              {t('assistant.usage.threadBreakdown', {
                input: formatCompact(threadTokens.input),
                cached: formatCompact(threadTokens.cached),
                output: formatCompact(threadTokens.output),
              })}
            </span>
          </div>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * Model tier selector (`DropdownMenu` + `DropdownMenuRadioGroup`, matching
 * shadcn AI Elements `/docs/ai-elements/base/model-selector`).
 */
export function ModelTierPicker({
  tier,
  onChange,
  models,
  disabled,
}: {
  tier: AiModelTier;
  onChange: (next: AiModelTier) => void;
  models: { default: string; cheap: string } | undefined;
  disabled: boolean;
}) {
  const { t } = useTranslation('ai');
  const label =
    tier === 'cheap'
      ? t('assistant.models.cheap')
      : t('assistant.models.default');

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            aria-label={t('assistant.models.label')}
            className="text-muted-foreground"
          />
        }
      >
        {label}
        <ChevronDownIcon data-icon="inline-end" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-60">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('assistant.models.label')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={tier}
            onValueChange={(value) => {
              if (value === 'default' || value === 'cheap') onChange(value);
            }}
          >
            <DropdownMenuRadioItem value="default">
              <div className="flex flex-col">
                <span>{t('assistant.models.default')}</span>
                {models?.default && (
                  <span className="text-xs text-muted-foreground">
                    {models.default}
                  </span>
                )}
              </div>
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="cheap">
              <div className="flex flex-col">
                <span>{t('assistant.models.cheap')}</span>
                {models?.cheap && (
                  <span className="text-xs text-muted-foreground">
                    {models.cheap}
                  </span>
                )}
              </div>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Human-in-the-loop confirmation card (`Item` + `ItemActions`, matching shadcn
 * AI Elements `/docs/ai-elements/base/confirmation`).
 */
export function ConfirmationActionCard({
  proposal,
  onDecided,
}: {
  proposal: ProposedActionPart;
  onDecided?: (action: AiAction) => void;
}) {
  const { t } = useTranslation('ai');
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    ...aiActionQuery(proposal.actionId),
    meta: { errorToast: false },
    retry: false,
  });

  const approveMutation = useMutation({
    mutationFn: () => approveAiAction(proposal.actionId),
    onSuccess: (updated) => {
      queryClient.setQueryData(aiKeys.action(proposal.actionId), updated);
      onDecided?.(updated);
    },
    onError: () => {
      // Sync server state: recoverable reauthentication_required leaves status
      // `pending`, while permanent errors mark the proposal `failed`.
      void queryClient.invalidateQueries({
        queryKey: aiKeys.action(proposal.actionId),
      });
    },
  });

  const denyMutation = useMutation({
    mutationFn: () => denyAiAction(proposal.actionId),
    onSuccess: (updated) => {
      queryClient.setQueryData(aiKeys.action(proposal.actionId), updated);
      onDecided?.(updated);
    },
  });

  const actionState =
    approveMutation.data?.status ??
    denyMutation.data?.status ??
    statusQuery.data?.status ??
    'pending';

  const pending = actionState === 'pending';
  const mutating = approveMutation.isPending || denyMutation.isPending;
  const mutationError = approveMutation.error ?? denyMutation.error;
  const storedError =
    actionState === 'failed' &&
    typeof statusQuery.data?.result?.error === 'string'
      ? statusQuery.data.result.error
      : undefined;
  const errorMessage = mutationError
    ? isApiError(mutationError)
      ? (mutationError.detail ?? mutationError.message)
      : mutationError instanceof Error
        ? mutationError.message
        : t('errors.generic')
    : storedError;

  const payloadPreview = JSON.stringify(proposal.payload, null, 2);
  const actionResult =
    approveMutation.data?.result ?? statusQuery.data?.result ?? null;
  const resultPreview =
    actionResult !== null ? JSON.stringify(actionResult, null, 2) : null;
  const apiMethod =
    proposal.action === 'api.call' &&
    typeof proposal.payload.method === 'string'
      ? proposal.payload.method.toUpperCase()
      : null;
  const apiPath =
    proposal.action === 'api.call' && typeof proposal.payload.path === 'string'
      ? proposal.payload.path
      : null;

  return (
    <div className="flex w-full flex-col gap-2 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200">
      <Item variant="outline" size="sm">
        <ItemMedia variant="icon">
          {actionState === 'executed' ? (
            <CheckCircle2Icon aria-hidden />
          ) : actionState === 'denied' || actionState === 'failed' ? (
            <XCircleIcon aria-hidden />
          ) : (
            <ShieldAlertIcon aria-hidden />
          )}
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{proposal.summary}</ItemTitle>
          {apiMethod && apiPath ? (
            <ItemDescription className="flex items-center gap-1.5 font-mono text-xs">
              <Badge
                variant={apiMethod === 'DELETE' ? 'destructive' : 'secondary'}
                className="font-mono text-[10px]"
              >
                {apiMethod}
              </Badge>
              <span className="truncate">{apiPath}</span>
            </ItemDescription>
          ) : (
            <ItemDescription>{proposal.action}</ItemDescription>
          )}
        </ItemContent>
        <ItemActions>
          {pending ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={mutating}
                onClick={() => denyMutation.mutate()}
              >
                {denyMutation.isPending && <Spinner data-icon="inline-start" />}
                {t('assistant.confirmation.deny')}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={mutating}
                onClick={() => approveMutation.mutate()}
              >
                {approveMutation.isPending && (
                  <Spinner data-icon="inline-start" />
                )}
                {t('assistant.confirmation.approve')}
              </Button>
            </>
          ) : (
            <Badge
              variant={
                actionState === 'executed'
                  ? 'secondary'
                  : actionState === 'failed'
                    ? 'destructive'
                    : 'outline'
              }
            >
              {t(`assistant.confirmation.${actionState}`)}
            </Badge>
          )}
        </ItemActions>
      </Item>

      <Trace>
        <TraceCollapsible>
          <TraceCollapsibleTrigger>
            <TraceLine>
              <TraceTitle>{t('assistant.confirmation.details')}</TraceTitle>
            </TraceLine>
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>
            <CodeBlock size="sm">
              <CodeBlockContent wrap className="max-h-48">
                {payloadPreview}
              </CodeBlockContent>
            </CodeBlock>
          </TraceCollapsibleContent>
        </TraceCollapsible>
        {actionState === 'executed' && resultPreview && (
          <TraceCollapsible>
            <TraceCollapsibleTrigger>
              <TraceLine>
                <TraceTitle>{t('assistant.confirmation.result')}</TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <CodeBlock size="sm">
                <CodeBlockContent wrap className="max-h-48">
                  {resultPreview}
                </CodeBlockContent>
              </CodeBlock>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        )}
      </Trace>

      {errorMessage && (
        <Alert variant="destructive" role="alert">
          <CircleAlertIcon />
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/**
 * Approves the cards of one answer still pending, one after another in the
 * order shown: each runs as its own approval (permissions checked again, its
 * own result on its card), and `onDecided` hears them all at once.
 */
export function ApproveAllButton({
  proposals,
  onDecided,
}: {
  proposals: ProposedActionPart[];
  onDecided?: (actions: AiAction[]) => void;
}) {
  const { t } = useTranslation('ai');
  const queryClient = useQueryClient();
  const statuses = useQueries({
    queries: proposals.map((proposal) => ({
      ...aiActionQuery(proposal.actionId),
      meta: { errorToast: false },
      retry: false,
    })),
  });
  const pending = proposals.filter(
    (_, i) => statuses[i]?.data?.status === 'pending',
  );

  const approveAll = useMutation({
    mutationFn: async (ids: string[]) => {
      const decided: AiAction[] = [];
      for (const id of ids) {
        try {
          const updated = await approveAiAction(id);
          queryClient.setQueryData(aiKeys.action(id), updated);
          decided.push(updated);
        } catch {
          // The card shows why, from the action as stored.
          await queryClient.invalidateQueries({ queryKey: aiKeys.action(id) });
        }
      }
      return decided;
    },
    onSuccess: (decided) => onDecided?.(decided),
  });

  if (pending.length < 2 && !approveAll.isPending) return null;
  return (
    <Button
      type="button"
      variant="default"
      size="sm"
      className="self-end"
      disabled={approveAll.isPending}
      onClick={() => approveAll.mutate(pending.map((p) => p.actionId))}
    >
      {approveAll.isPending && <Spinner data-icon="inline-start" />}
      {t('assistant.confirmation.approveAll', {
        count: approveAll.variables?.length ?? pending.length,
      })}
    </Button>
  );
}

/**
 * Sources list + inline citation hover cards (`TraceCollapsible` + `HoverCard`,
 * matching shadcn AI Elements `/docs/ai-elements/base/sources` and
 * `/docs/ai-elements/base/inline-citation`).
 */
export function SourcesTrace({ sources }: { sources: SourceUrlItem[] }) {
  const { t } = useTranslation('ai');
  if (sources.length === 0) return null;

  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          <TraceLine>
            <TraceIcon>
              <GlobeIcon />
            </TraceIcon>
            <TraceTitle>
              {t('assistant.sources.used', { count: sources.length })}
            </TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <Trace>
            {sources.map((source) => (
              <HoverCard key={source.url}>
                <HoverCardTrigger
                  render={
                    <a
                      href={isSafeUrl(source.url) ? source.url : undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                    />
                  }
                >
                  <TraceLine>
                    <TraceIcon>
                      <GlobeIcon />
                    </TraceIcon>
                    <TraceTitle>
                      {source.title || source.url}
                      <span className="sr-only">
                        {t('assistant.sources.opensNewTab')}
                      </span>
                    </TraceTitle>
                    <TraceIcon>
                      <ArrowUpRightIcon />
                    </TraceIcon>
                  </TraceLine>
                </HoverCardTrigger>
                <HoverCardContent align="start" className="w-72">
                  <p className="text-xs font-medium">
                    {source.title || source.url}
                  </p>
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {source.url}
                  </p>
                </HoverCardContent>
              </HoverCard>
            ))}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

/** Pending attachment chips inside the prompt composer (`AttachmentGroup`). */
export function PendingAttachmentsStrip({
  attachments,
  onRemove,
}: {
  attachments: PendingAttachment[];
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation('ai');
  if (attachments.length === 0) return null;

  return (
    <AttachmentGroup className="px-2.5 pt-2 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-200">
      {attachments.map((file) => {
        const isImage = file.mediaType.startsWith('image/');
        return (
          <Attachment key={file.id} size="xs" state="done">
            <AttachmentMedia variant={isImage ? 'image' : 'icon'}>
              {isImage ? (
                <img src={file.url} alt={file.filename} />
              ) : (
                <FileTextIcon />
              )}
            </AttachmentMedia>
            <AttachmentContent>
              <AttachmentTitle>{file.filename}</AttachmentTitle>
              <AttachmentDescription>
                {formatBytes(file.size)}
              </AttachmentDescription>
            </AttachmentContent>
            <AttachmentActions>
              <AttachmentAction
                aria-label={t('assistant.attachments.remove', {
                  name: file.filename,
                })}
                onClick={() => onRemove(file.id)}
              >
                <XIcon />
              </AttachmentAction>
            </AttachmentActions>
          </Attachment>
        );
      })}
    </AttachmentGroup>
  );
}

/** Sent attachments rendered inside a user message (`Attachment`). */
export function MessageAttachments({
  files,
}: {
  files: { filename?: string; mediaType?: string; url?: string }[];
}) {
  if (files.length === 0) return null;
  return (
    <AttachmentGroup className="justify-end">
      {files.map((file, idx) => {
        const name = file.filename || 'attachment';
        const isImage = Boolean(
          file.mediaType?.startsWith('image/') && file.url,
        );
        return (
          <Attachment key={`${name}-${idx}`} size="xs" state="done">
            <AttachmentMedia variant={isImage ? 'image' : 'icon'}>
              {isImage ? <img src={file.url} alt={name} /> : <FileTextIcon />}
            </AttachmentMedia>
            <AttachmentContent>
              <AttachmentTitle>{name}</AttachmentTitle>
              {file.mediaType && (
                <AttachmentDescription>{file.mediaType}</AttachmentDescription>
              )}
            </AttachmentContent>
          </Attachment>
        );
      })}
    </AttachmentGroup>
  );
}

/**
 * Conversation rewind checkpoint (`Marker` separator + button, matching shadcn
 * AI Elements `/docs/ai-elements/base/checkpoint`).
 */
export function CheckpointMarker({
  disabled,
  onRewind,
}: {
  disabled: boolean;
  onRewind: () => void;
}) {
  const { t } = useTranslation('ai');
  return (
    <Marker variant="separator" className="my-1 opacity-70 hover:opacity-100">
      <MarkerContent>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={disabled}
          onClick={onRewind}
        >
          <RotateCcwIcon data-icon="inline-start" aria-hidden />
          {t('assistant.checkpoint.rewind')}
        </Button>
      </MarkerContent>
    </Marker>
  );
}
