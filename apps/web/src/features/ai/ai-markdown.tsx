import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from '@nestjs-monorepo/ui/components/code-block';
import {
  Streamdown,
  type Components as StreamdownComponents,
} from 'streamdown';
import { isSafeUrl } from '@/components/markdown/safe-url';
import 'streamdown/styles.css';

function FencedCodeBlock({
  code,
  language,
}: {
  code: string;
  language: string;
}) {
  return (
    <CodeBlock className="my-2">
      {language ? (
        <CodeBlockHeader>
          <CodeBlockTitle>{language}</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={code} />
          </CodeBlockActions>
        </CodeBlockHeader>
      ) : (
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} />
        </CodeBlockActions>
      )}
      <CodeBlockContent wrap className="max-h-72">
        {code}
      </CodeBlockContent>
    </CodeBlock>
  );
}

// Model output is untrusted (it may repeat what a record said): no images (a
// remote one tells its host what was read), links like the Markdown viewer's.
const streamdownComponents: StreamdownComponents = {
  img: () => null,
  a({ href, children }) {
    if (!isSafeUrl(href)) return <>{children}</>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children, node: _node, ...rest }) {
    const raw = String(children).replace(/\n$/, '');
    const langMatch = /language-([^\s]+)/.exec(className ?? '');
    const isBlock = Boolean(langMatch) || raw.includes('\n');
    if (!isBlock) {
      return (
        <code
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]"
          {...rest}
        >
          {children}
        </code>
      );
    }
    return <FencedCodeBlock code={raw} language={langMatch?.[1] ?? ''} />;
  },
};

export function AssistantMarkdown({
  text,
  streaming,
}: {
  text: string;
  streaming: boolean;
}) {
  return (
    <Streamdown
      isAnimating={streaming}
      // A model sends ~60 words a second in bursts of several: at Streamdown's
      // defaults (40 ms, 320 ms backlog) a burst lands at once. A word every
      // 30 ms, up to 2 s behind the stream, reads as steady typing.
      animated={{
        animation: 'fadeIn',
        duration: 150,
        sep: 'word',
        stagger: 30,
        maxBacklogMs: 2000,
      }}
      caret="block"
      components={streamdownComponents}
      skipHtml
      className="flex flex-col gap-2 text-sm leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
    >
      {text}
    </Streamdown>
  );
}
