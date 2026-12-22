import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@nestjs-monorepo/ui/components/tabs';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Page, PageHeader } from '@/components/page-header';
import { useAttended } from '@/lib/attended';
import { BacklogPanel } from './backlog-panel';
import { DiagnosticsPanel } from './diagnostics-panel';
import { EventsPanel } from './events-panel';
import { OutboxPanel } from './outbox-panel';
import { QueuesPanel } from './queues-panel';

const tabs = ['queues', 'outbox', 'backlog', 'events', 'diagnostics'] as const;
type Tab = (typeof tabs)[number];

/**
 * What runs in the background, for the deployment's operators: the job
 * queues, the outbox with its dead letters, the scoped backlog recovery, and a live log of every
 * engine's events, and the integrations' diagnostics. Only the open tab is mounted, so the live stream (and
 * the polling of the other two) runs only while it is looked at.
 */
export function OpsPage() {
  const { t } = useTranslation('ops');
  const [tab, setTab] = useState<Tab>('queues');
  const attended = useAttended();
  return (
    <Page>
      <PageHeader title={t('title')} description={t('description')} />
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {!attended && t('paused')}
      </p>
      <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)}>
        <TabsList>
          {tabs.map((name) => (
            <TabsTrigger key={name} value={name}>
              {t(`tabs.${name}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        {/* A panel of a tab left is unmounted (Base UI's default), so its
            stream closes and its polling stops. */}
        <TabsContent value="queues">
          <QueuesPanel />
        </TabsContent>
        <TabsContent value="outbox">
          <OutboxPanel />
        </TabsContent>
        <TabsContent value="backlog">
          <BacklogPanel />
        </TabsContent>
        <TabsContent value="events">
          <EventsPanel />
        </TabsContent>
        <TabsContent value="diagnostics">
          <DiagnosticsPanel />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
