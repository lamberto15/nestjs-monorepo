import { Button } from '@nestjs-monorepo/ui/components/button';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

/**
 * Cancels a job that waits or runs: `cancel` asks the API and refetches what
 * shows the job. Busy until the job is over: a running one ends at its
 * worker's next batch, as its event or the poll tells.
 */
export function CancelJobButton(props: { cancel: () => Promise<unknown> }) {
  const { t } = useTranslation();
  const cancel = useMutation({ mutationFn: props.cancel });
  const busy = cancel.isPending || cancel.isSuccess;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={() => cancel.mutate()}
    >
      {busy && <Spinner />}
      {t('jobs.cancel')}
    </Button>
  );
}
