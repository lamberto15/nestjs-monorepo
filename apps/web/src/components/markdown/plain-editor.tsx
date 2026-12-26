import { Textarea } from '@nestjs-monorepo/ui/components/textarea';
import { useId } from 'react';

export interface MarkdownEditorProps {
  value: string;
  onChange: (markdown: string) => void;
  onBlur?: () => void;
  id?: string;
  labelledBy?: string;
  describedBy?: string;
  invalid?: boolean;
}

/** The Markdown as written, in a plain textarea, with why it is not in the rich text editor. */
export function PlainEditor(props: MarkdownEditorProps & { notice: string }) {
  const noticeId = useId();
  return (
    <>
      <Textarea
        id={props.id}
        rows={8}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        onBlur={props.onBlur}
        aria-labelledby={props.labelledBy}
        aria-describedby={[noticeId, props.describedBy]
          .filter(Boolean)
          .join(' ')}
        aria-invalid={props.invalid}
      />
      <p id={noticeId} role="status" className="text-xs text-muted-foreground">
        {props.notice}
      </p>
    </>
  );
}
