import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@nestjs-monorepo/ui/components/popover';
import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { CheckIcon, HistoryIcon, Trash2Icon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import type { useAiThreads } from './use-ai-threads';

export function AiThreadHistory({
  open,
  onOpenChange,
  finalFocus,
  threads,
  loading,
  activeThreadId,
  deleting,
  onSelect,
  onDelete,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus: ComponentProps<typeof PopoverContent>['finalFocus'];
  threads: ReturnType<typeof useAiThreads>['items'];
  loading: boolean;
  activeThreadId: string | null;
  deleting: boolean;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const { t } = useTranslation('ai');

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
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
      <PopoverContent align="end" className="w-80 p-2" finalFocus={finalFocus}>
        <PopoverHeader className="px-2 py-1">
          <PopoverTitle>{t('assistant.historyTitle')}</PopoverTitle>
        </PopoverHeader>
        {loading ? (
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
                    onClick={() => onSelect(thread.id)}
                  >
                    {isActive && (
                      <CheckIcon data-icon="inline-start" aria-hidden />
                    )}
                    <span className="truncate">{label}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`${t('assistant.deleteThread')}: ${label}`}
                    disabled={deleting}
                    onClick={() => onDelete(thread.id)}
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
  );
}
