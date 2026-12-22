import { Button } from '@nestjs-monorepo/ui/components/button';
import { Spinner } from '@nestjs-monorepo/ui/components/spinner';
import { useTranslation } from 'react-i18next';

/** The next cursor page of a forms list, while there is one. */
export function LoadMore(props: {
  list: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => unknown;
  };
}) {
  const { t } = useTranslation('forms');
  const { list } = props;
  if (!list.hasNextPage) return null;
  return (
    <Button
      variant="outline"
      className="self-center"
      disabled={list.isFetchingNextPage}
      onClick={() => void list.fetchNextPage()}
    >
      {list.isFetchingNextPage && <Spinner />}
      {t('loadMore')}
    </Button>
  );
}
