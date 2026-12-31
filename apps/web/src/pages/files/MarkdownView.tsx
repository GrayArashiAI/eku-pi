import type { ComponentProps, ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fileUrl } from '../../api/files.js';
import { linkedFile } from './places.js';

const LINK =
  'text-[var(--color-info-fg)] underline decoration-[var(--color-info-edge)] hover:decoration-current';

function OutsideLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={LINK}>
      {children}
    </a>
  );
}

const heading = (look: string) =>
  function Heading({ children }: ComponentProps<'h2'>) {
    return <h3 className={`mt-6 mb-2 first:mt-0 font-medium ${look}`}>{children}</h3>;
  };
const Title = heading('text-[20px] leading-7 tracking-[-0.02em]');
const Section = heading('text-[15px] leading-5');
const Part = heading('text-[14px] leading-6');

const LOOK: Components = {
  h1: Title,
  h2: Section,
  h3: Part,
  h4: Part,
  h5: Part,
  h6: Part,
  p: ({ children }) => <p className="my-3 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-3 pl-5 list-disc space-y-1">{children}</ul>,
  ol: ({ children, start }) => (
    <ol start={start} className="my-3 pl-6 list-decimal space-y-1">
      {children}
    </ol>
  ),
  // The checkbox of a task stands where the others have their dot.
  li: ({ className, children }) => (
    <li className={className === 'task-list-item' ? 'list-none' : undefined}>{children}</li>
  ),
  input: ({ checked }) => (
    <input type="checkbox" checked={checked} disabled className="-ml-5 mr-1 align-[-1px]" />
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-3 px-4 py-2.5 rounded-[var(--radius-panel)] bg-[var(--color-inset)] text-[var(--color-graphite)]">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-6 border-[var(--color-divider)]" />,
  pre: ({ children }) => (
    <pre className="my-3 px-3 py-2.5 overflow-x-auto rounded-[var(--radius-panel)] bg-[var(--color-inset)] font-mono text-[12px] leading-[18px] [&_code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="px-1 py-px rounded-[var(--radius-chip)] bg-[var(--color-inset)] font-mono text-[12px]">
      {children}
    </code>
  ),
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto">
      <table className="text-[13px] leading-5 [&_th]:font-medium [&_th]:text-left [&_:is(th,td)]:px-3 [&_:is(th,td)]:py-1.5 [&_:is(th,td)]:border [&_:is(th,td)]:border-[var(--color-divider)]">
        {children}
      </table>
    </div>
  ),
};

/** A Markdown file as a page. HTML in it stays text. */
export function MarkdownView({ place, path, text }: { place: string; path: string; text: string }) {
  const urlOf = (href: string | undefined) => {
    if (!href) return null;
    const file = linkedFile({ place, path }, href);
    return file ? fileUrl(file.place, file.path) : href;
  };
  return (
    <div className="max-w-[720px] mx-auto px-5 py-5 md:py-8 text-[14px] leading-6 [overflow-wrap:anywhere]">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          ...LOOK,
          a: ({ href, children }) => {
            const url = urlOf(href);
            // The headings are no targets, and an address with only a # would leave the page.
            return url === null || url.startsWith('#') ? (
              children
            ) : (
              <OutsideLink href={url}>{children}</OutsideLink>
            );
          },
          img: ({ src, alt }) => {
            const url = typeof src === 'string' ? urlOf(src) : null;
            if (url === null) return alt;
            // The console loads pictures from its own address only.
            return url.startsWith('/api/') ? (
              <img
                src={url}
                alt={alt ?? ''}
                loading="lazy"
                className="inline max-w-full rounded-[var(--radius-control)]"
              />
            ) : (
              <OutsideLink href={url}>{alt || '图片'}</OutsideLink>
            );
          },
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
