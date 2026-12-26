import { Button } from '@nestjs-monorepo/ui/components/button';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@nestjs-monorepo/ui/components/sheet';
import { useQuery } from '@tanstack/react-query';
import { SparklesIcon } from 'lucide-react';
import { lazy, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LazyPart, PartFailed } from '@/components/lazy-part';
import { aiOffQuery } from '@/features/ai/api';
import { useFeature } from '@/lib/features';

const AiAssistantDrawer = lazy(() => import('./ai-assistant-drawer'));

/**
 * Header trigger for the In-App AI Assistant drawer. Hidden when the server
 * has no AI provider (`GET /v1/features` `ai`) or the tenant's `ai.enabled`
 * setting is off. The chat drawer and AI SDK chunk load on first open and stay
 * mounted across page navigations so ephemeral chat state is preserved.
 */
export function AiAssistant() {
  const { t } = useTranslation('ai');
  const providerOn = useFeature('ai');
  const off = useQuery(aiOffQuery).data === true;
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  if (!providerOn || off) {
    return null;
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={t('assistant.trigger')}
        onClick={() => {
          setMounted(true);
          setOpen(true);
        }}
      >
        <SparklesIcon />
      </Button>
      {mounted && (
        <LazyPart
          loading={null}
          failed={
            <Sheet open={open} onOpenChange={setOpen}>
              <SheetContent>
                <SheetHeader>
                  <SheetTitle>{t('assistant.title')}</SheetTitle>
                  <PartFailed />
                </SheetHeader>
              </SheetContent>
            </Sheet>
          }
        >
          <AiAssistantDrawer open={open} onOpenChange={setOpen} />
        </LazyPart>
      )}
    </>
  );
}
