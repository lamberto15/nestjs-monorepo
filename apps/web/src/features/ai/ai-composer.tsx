import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '@nestjs-monorepo/ui/components/input-group';
import { PaperclipIcon, SendHorizontalIcon, SquareIcon } from 'lucide-react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ModelTierPicker,
  PendingAttachmentsStrip,
} from './ai-assistant-elements';
import type { AiModelTier, AiUsage } from './api';
import type { useAttachments } from './use-attachments';

export function AiComposer({
  input,
  onInputChange,
  onSend,
  onStop,
  inputRef,
  attachments,
  modelTier,
  onModelTierChange,
  models,
  busy,
  blocked,
}: {
  input: string;
  onInputChange: (input: string) => void;
  onSend: () => void;
  onStop: () => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  attachments: ReturnType<typeof useAttachments>;
  modelTier: AiModelTier;
  onModelTierChange: (tier: AiModelTier) => void;
  models: AiUsage['models'] | undefined;
  busy: boolean;
  blocked: boolean;
}) {
  const { t } = useTranslation('ai');
  const { fileInputRef } = attachments;

  return (
    <form
      className="flex flex-col gap-2 border-t p-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.txt,.csv,.md,.json"
        onChange={(event) => void attachments.add(event.target.files)}
      />
      <InputGroup>
        <PendingAttachmentsStrip
          attachments={attachments.items}
          onRemove={attachments.remove}
        />
        <InputGroupTextarea
          ref={inputRef}
          aria-label={t('assistant.inputLabel')}
          placeholder={t('assistant.placeholder')}
          value={input}
          disabled={busy || blocked}
          rows={2}
          className="min-h-11 max-h-36"
          onChange={(event) => onInputChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              onSend();
            }
          }}
        />
        <InputGroupAddon align="block-end" className="justify-between">
          <div className="flex items-center gap-1">
            <InputGroupButton
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={busy || blocked || attachments.full}
              aria-label={t('assistant.attachments.add')}
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon aria-hidden />
            </InputGroupButton>
            <ModelTierPicker
              tier={modelTier}
              onChange={onModelTierChange}
              models={models}
              disabled={busy || blocked}
            />
          </div>
          {busy ? (
            <InputGroupButton
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label={t('assistant.stop')}
              onClick={onStop}
            >
              <SquareIcon aria-hidden />
            </InputGroupButton>
          ) : (
            <InputGroupButton
              type="submit"
              variant="default"
              size="icon-sm"
              disabled={
                (!input.trim() && attachments.items.length === 0) || blocked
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
  );
}
