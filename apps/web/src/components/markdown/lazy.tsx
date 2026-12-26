import { Skeleton } from '@nestjs-monorepo/ui/components/skeleton';
import { lazy } from 'react';
import { useTranslation } from 'react-i18next';
import { LazyPart, PartFailed } from '@/components/lazy-part';
import { PlainEditor, type MarkdownEditorProps } from './plain-editor';

// The editor and the viewer are the heavy parts (ProseMirror, the Markdown
// parsers): each is its own chunk, fetched only when a page needs it, so the
// main bundle stays what it was.
const View = lazy(() =>
  import('./markdown-view').then((m) => ({ default: m.MarkdownView })),
);
const Editor = lazy(() =>
  import('./markdown-editor').then((m) => ({ default: m.MarkdownEditor })),
);

/**
 * A Markdown body; until its chunk arrives, and without it, the text as
 * written. The viewer of what `form.MarkdownField` writes: the detail page of
 * a feature with a `markdown` field (`pnpm feature:add`) shows it.
 * @public
 */
export function MarkdownText(props: { children: string }) {
  const asWritten = (
    <p className="break-words whitespace-pre-wrap">{props.children}</p>
  );
  return (
    <LazyPart
      loading={asWritten}
      failed={
        <>
          {asWritten}
          <PartFailed />
        </>
      }
    >
      <View>{props.children}</View>
    </LazyPart>
  );
}

/** The editor; without its chunk, the same text in a plain textarea. */
export function LazyMarkdownEditor(props: MarkdownEditorProps) {
  const { t } = useTranslation('markdown');
  return (
    <LazyPart
      loading={<Skeleton className="h-48 w-full" aria-hidden />}
      failed={<PlainEditor {...props} notice={t('notLoaded')} />}
    >
      <Editor {...props} />
    </LazyPart>
  );
}
