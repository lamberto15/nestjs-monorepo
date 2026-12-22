import { Badge } from '@nestjs-monorepo/ui/components/badge';
import { Button } from '@nestjs-monorepo/ui/components/button';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@nestjs-monorepo/ui/components/table';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { PlusIcon } from 'lucide-react';
import { parseAsString, useQueryState } from 'nuqs';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useSwitchTenant } from '@/components/tenant-switcher';
import { EmptyState } from '@/components/empty-state';
import { SearchBox } from '@/components/list-page';
import { Page, PageHeader } from '@/components/page-header';
import { formatDateTime } from '@/lib/date-time';
import { errorMessage } from '@/lib/errors';
import { useMe } from '@/lib/features';
import { SEARCH_KEY } from '@/lib/list-query';
import { tenantsQuery } from '@/lib/session';
import { FormAlert } from '@/lib/form';
import { CreateTenantDialog } from './create-tenant-dialog';
import { deletionPending, tenantsAdminQuery, useCreateTenant } from './queries';

/**
 * Every tenant of the deployment, for its operators, a page at a time or
 * searched by name or slug, and a form to make one with its first
 * administrator. A name opens the tenant (rename, slug, deactivate:
 * `tenant-detail.tsx`). A tenant the user is a member of can be switched to
 * from here.
 */
export function TenantsPage() {
  const { t } = useTranslation('tenants');
  const [search, setSearch] = useQueryState(
    SEARCH_KEY,
    parseAsString.withDefault(''),
  );
  const list = useInfiniteQuery(tenantsAdminQuery(search));
  const tenants = list.data?.pages.flatMap((page) => page.items) ?? [];
  const mine = useQuery(tenantsQuery);
  const me = useMe();
  const [creating, setCreating] = useState(false);
  const create = useCreateTenant();
  const switchTenant = useSwitchTenant();
  const memberOf = new Set(mine.data?.items.map((tenant) => tenant.id));
  return (
    <Page>
      <PageHeader
        title={t('list.title')}
        description={t('list.description')}
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            {t('list.create')}
          </Button>
        }
      />
      <SearchBox
        value={search}
        onSearch={(typed) => void setSearch(typed || null)}
      />
      {list.isError && <FormAlert message={errorMessage(list.error)} />}
      {list.isPending ? (
        <Spinner />
      ) : tenants.length ? (
        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('list.columns.name')}</TableHead>
                <TableHead>{t('list.columns.slug')}</TableHead>
                <TableHead>{t('list.columns.status')}</TableHead>
                <TableHead>{t('list.columns.created')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('list.columns.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tenants.map((tenant) => (
                <TableRow key={tenant.id}>
                  <TableCell className="font-medium">
                    <Link
                      to="/tenants/$id"
                      params={{ id: tenant.id }}
                      className="underline-offset-4 hover:underline"
                    >
                      {tenant.name}
                    </Link>
                    {tenant.operator && (
                      <Badge variant="secondary" className="ms-2">
                        {t('list.operator')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {tenant.slug}
                  </TableCell>
                  <TableCell>
                    <Badge variant={tenant.active ? 'default' : 'outline'}>
                      {t(`status.${tenant.active ? 'active' : 'inactive'}`)}
                    </Badge>
                    {deletionPending(tenant) ? (
                      <Badge
                        variant="destructive"
                        className="ms-2"
                        title={t('list.erasedOn', {
                          date: formatDateTime(tenant.deletionScheduledFor),
                        })}
                      >
                        {t('status.deletionPending')}
                      </Badge>
                    ) : (
                      tenant.deletionStartedAt && (
                        <Badge variant="destructive" className="ms-2">
                          {t('status.erasing')}
                        </Badge>
                      )
                    )}
                  </TableCell>
                  <TableCell>{formatDateTime(tenant.createdAt)}</TableCell>
                  <TableCell className="text-end">
                    {tenant.id === me?.tenant?.id ? (
                      <span className="text-xs text-muted-foreground">
                        {t('list.current')}
                      </span>
                    ) : (
                      memberOf.has(tenant.id) && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={switchTenant.isPending}
                          onClick={() => switchTenant.mutate(tenant.id)}
                        >
                          {t('list.switch')}
                        </Button>
                      )
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        list.isSuccess && (
          <EmptyState title={t(search ? 'list.noMatch' : 'list.empty')} />
        )
      )}
      {list.hasNextPage && (
        <Button
          variant="outline"
          className="self-start"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage && <Spinner />}
          {t('common:list.loadMore')}
        </Button>
      )}
      {/* Mounted only while open: a cancelled draft doesn't come back. */}
      {creating && (
        <CreateTenantDialog
          open
          onOpenChange={setCreating}
          onCreate={async (body) => {
            const tenant = await create.mutateAsync(body);
            toast.success(
              t('create.done', {
                name: tenant.name,
                email: body.administratorEmail,
              }),
            );
            return tenant;
          }}
        />
      )}
    </Page>
  );
}
