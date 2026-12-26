import { Badge } from '@nestjs-monorepo/ui/components/badge';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@nestjs-monorepo/ui/components/table';
import { useQuery } from '@tanstack/react-query';
import { useAttended } from '@/lib/attended';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ConfirmButton } from '@/components/confirm-button';
import { useDateTimeFormat } from '@/lib/date-time';
import { errorMessage } from '@/lib/errors';
import { useCan } from '@/lib/features';
import { FormAlert } from '@/lib/form';
import {
  opsFailedJobsQuery,
  REFRESH_MS,
  opsQueuesQuery,
  usePauseQueue,
  useRetryFailed,
  type QueueCounts,
} from './queries';

const states = [
  'waiting',
  'active',
  'delayed',
  'failed',
  'completed',
] as const satisfies readonly (keyof QueueCounts)[];

/** The background job queues: counts by state, the latest failures, retry. */
export function QueuesPanel() {
  const { t } = useTranslation('ops');
  const attended = useAttended();
  const queues = useQuery({
    ...opsQueuesQuery,
    refetchInterval: attended && REFRESH_MS,
  });
  const retry = useRetryFailed();
  const pause = usePauseQueue();
  const canManage = useCan('Access.retryJobs');
  if (queues.isPending) {
    return <Spinner />;
  }
  if (queues.isError) {
    return <FormAlert message={errorMessage(queues.error)} />;
  }
  if (queues.data.items.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('queues.empty')}</p>;
  }
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('queues.name')}</TableHead>
              {states.map((state) => (
                <TableHead key={state} className="text-end">
                  {t(`queues.states.${state}`)}
                </TableHead>
              ))}
              <TableHead>
                <span className="sr-only">{t('queues.actions')}</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {queues.data.items.map((queue) => (
              <TableRow key={queue.name}>
                <TableCell className="font-mono text-xs">
                  {queue.name}
                  {queue.paused && (
                    <Badge variant="outline" className="ms-2">
                      {t('queues.paused')}
                    </Badge>
                  )}
                </TableCell>
                {states.map((state) => (
                  <TableCell key={state} className="text-end tabular-nums">
                    {queue.counts[state]}
                  </TableCell>
                ))}
                <TableCell className="flex justify-end gap-2">
                  {canManage && (
                    <ConfirmButton
                      size="sm"
                      variant="outline"
                      allowInMaintenance
                      label={t(
                        queue.paused
                          ? 'queues.resumeLabel'
                          : 'queues.pauseLabel',
                        {
                          name: queue.name,
                        },
                      )}
                      title={t(
                        queue.paused
                          ? 'queues.resumeTitle'
                          : 'queues.pauseTitle',
                        {
                          name: queue.name,
                        },
                      )}
                      description={t(
                        queue.paused
                          ? 'queues.resumeDescription'
                          : 'queues.pauseDescription',
                      )}
                      confirm={t(
                        queue.paused ? 'queues.resume' : 'queues.pause',
                      )}
                      onConfirm={() =>
                        pause.mutateAsync({
                          name: queue.name,
                          paused: !queue.paused,
                        })
                      }
                    >
                      {t(queue.paused ? 'queues.resume' : 'queues.pause')}
                    </ConfirmButton>
                  )}
                  {canManage && queue.counts.failed > 0 && (
                    <ConfirmButton
                      size="sm"
                      // /v1/ops answers in read-only and maintenance mode too.
                      allowInMaintenance
                      title={t('queues.retryTitle', { name: queue.name })}
                      description={t('queues.retryDescription', {
                        count: queue.counts.failed,
                      })}
                      confirm={t('queues.retry')}
                      onConfirm={async () => {
                        const { retried } = await retry.mutateAsync(queue.name);
                        toast.success(t('queues.retried', { count: retried }));
                      }}
                    >
                      {t('queues.retry')}
                    </ConfirmButton>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {queues.data.items
        .filter((queue) => queue.counts.failed > 0)
        .map((queue) => (
          <FailedJobs key={queue.name} name={queue.name} />
        ))}
    </div>
  );
}

/** The latest failed jobs of one queue (asked only for a queue that has some). */
function FailedJobs({ name }: { name: string }) {
  const { t } = useTranslation('ops');
  const formatDateTime = useDateTimeFormat();
  const attended = useAttended();
  const jobs = useQuery({
    ...opsFailedJobsQuery(name),
    refetchInterval: attended && REFRESH_MS,
  });
  if (!jobs.data || jobs.data.items.length === 0) {
    return null;
  }
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{t('queues.failures', { name })}</h3>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('queues.job')}</TableHead>
              <TableHead className="text-end">{t('queues.attempts')}</TableHead>
              <TableHead>{t('queues.reason')}</TableHead>
              <TableHead>{t('queues.failedAt')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {jobs.data.items.map((job) => (
              <TableRow key={job.id ?? `${job.name}-${job.queuedAt}`}>
                <TableCell className="font-mono text-xs">{job.name}</TableCell>
                <TableCell className="text-end tabular-nums">
                  {job.attempts}
                </TableCell>
                {/* The job's error text: remote, shown as text. */}
                <TableCell className="max-w-md break-words whitespace-normal text-xs">
                  {job.reason}
                </TableCell>
                <TableCell>
                  {job.finishedAt ? formatDateTime(job.finishedAt) : '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
