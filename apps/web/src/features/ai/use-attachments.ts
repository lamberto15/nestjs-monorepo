import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/i18n';
import { formatSize } from '@/lib/format-size';
import type { PendingAttachment } from './ai-assistant-elements';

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

/** The files picked for the next message. */
export function useAttachments({
  maxBytes,
  onError,
}: {
  // Not known yet: the server refuses what is too large.
  maxBytes: number | undefined;
  onError: (error: Error | null) => void;
}) {
  const { t } = useTranslation('ai');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const add = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    onError(null);
    const next: PendingAttachment[] = [...attachments];
    for (const file of Array.from(fileList)) {
      if (next.length >= MAX_ATTACHMENTS) {
        onError(new Error(t('assistant.attachments.tooMany')));
        break;
      }
      if (
        maxBytes !== undefined &&
        next.reduce((sum, { size }) => sum + size, file.size) > maxBytes
      ) {
        onError(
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
        onError(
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

  return {
    items: attachments,
    full: attachments.length >= MAX_ATTACHMENTS,
    fileInputRef,
    add,
    remove: (id: string) =>
      setAttachments((prev) => prev.filter((item) => item.id !== id)),
    clear: () => setAttachments([]),
  };
}
