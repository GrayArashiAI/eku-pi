import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { LinkButton } from '../../components/ui/button.js';
import { EmptyState } from '../../components/ui/status.js';
import { useDrawn } from './entries.js';
import { parseRows } from './tables.js';

/** Where a file stands that is no text, in the middle of the window. */
export function Stage({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center justify-center size-full p-3 md:p-5 bg-[var(--color-inset)]">
      {children}
    </div>
  );
}

export function NoPreview({ title, download }: { title: string; download: string }) {
  return (
    <Stage>
      <EmptyState
        title={title}
        description="下载后可以用别的程序打开。"
        action={
          <LinkButton href={download} download>
            下载
          </LinkButton>
        }
      />
    </Stage>
  );
}

/** A picture that fits the window, or at its own size where that is larger. */
export function Picture({
  src,
  name,
  onBroken,
}: {
  src: string;
  name: string;
  onBroken: () => void;
}) {
  const [isSmaller, setSmaller] = useState(false);
  /** The clicked point as shares of the picture, while it stands at its own size. */
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const area = areaRef.current;
    const image = imageRef.current;
    if (point === null || !area || !image) return;
    area.scrollTo(
      image.offsetLeft + point.x * image.offsetWidth - area.clientWidth / 2,
      image.offsetTop + point.y * image.offsetHeight - area.clientHeight / 2,
    );
  }, [point]);
  const large = point !== null;
  // Without anything to do, the button is only the picture.
  const hint = large ? '缩小到窗口大小' : isSmaller ? '按原始大小显示' : undefined;
  return (
    <div
      ref={areaRef}
      data-scroll-area
      className="relative size-full overflow-auto bg-[var(--color-inset)]"
    >
      <button
        type="button"
        disabled={hint === undefined}
        aria-label={hint}
        title={hint}
        onClick={(e) => {
          const box = imageRef.current?.getBoundingClientRect();
          if (large || !box) setPoint(null);
          else {
            setPoint({
              x: (e.clientX - box.left) / box.width,
              y: (e.clientY - box.top) / box.height,
            });
          }
        }}
        className={`flex items-center justify-center p-3 md:p-5 -outline-offset-2 disabled:cursor-default ${
          large ? 'min-w-full w-max min-h-full cursor-zoom-out' : 'size-full cursor-zoom-in'
        }`}
      >
        <img
          ref={imageRef}
          src={src}
          alt={name}
          onLoad={(e) => {
            const { naturalWidth, clientWidth } = e.currentTarget;
            setSmaller(naturalWidth > clientWidth + 1);
          }}
          onError={onBroken}
          className={large ? 'max-w-none' : 'max-w-full max-h-full object-contain'}
        />
      </button>
    </div>
  );
}

/** Lines drawn at once; a long text is slow to lay out as a whole. */
const LINES_AT_ONCE = 3000;

/** A text with the numbers of its lines, which are not copied along. */
export function Lines({ text }: { text: string }) {
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text]);
  const { drawn, endRef } = useDrawn(LINES_AT_ONCE);
  const gutter = `${Math.max(2, String(lines.length).length) + 2}ch`;
  return (
    <div
      style={{ '--gutter': gutter } as CSSProperties}
      className="py-3 font-mono text-[12px] leading-[18px] [counter-reset:line] [tab-size:4]"
    >
      {lines.slice(0, drawn).map((line, i) => (
        <div
          key={`line-${i}`}
          className="relative pl-[calc(var(--gutter)+12px)] pr-4 min-h-[18px] whitespace-pre-wrap [overflow-wrap:anywhere] [counter-increment:line] before:absolute before:left-0 before:w-(--gutter) before:text-right before:content-[counter(line)] before:text-[var(--color-faint)] before:select-none"
        >
          {line}
        </div>
      ))}
      {drawn < lines.length && <div key={drawn} ref={endRef} className="h-12" />}
    </div>
  );
}

const SHOWN_ROWS = 500;

/** A CSV or TSV file as a table, its first row as the heads. */
export function DataTable({ text, separator }: { text: string; separator: string }) {
  const { rows, more } = useMemo(
    () => parseRows(text, separator, SHOWN_ROWS + 1),
    [text, separator],
  );
  const [heads = [], ...body] = rows;
  const width = rows.reduce((most, row) => Math.max(most, row.length), 0);
  const columns = Array.from({ length: width }, (_, i) => i);
  const cell =
    'px-3 first:pl-4 py-1.5 border-b border-r border-[var(--color-hairline)] align-top max-w-[360px] whitespace-pre-wrap [overflow-wrap:anywhere]';
  if (width === 0) return <EmptyState title="空文件" />;
  return (
    <>
      <table className="border-separate border-spacing-0 text-left text-[13px] leading-5">
        <thead>
          <tr>
            {columns.map((i) => (
              <th
                key={i}
                className={`${cell} sticky top-0 min-w-16 bg-[var(--color-layer)] font-medium`}
              >
                {heads[i]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, n) => (
            <tr key={`row-${n}`}>
              {columns.map((i) => (
                <td key={i} className={cell}>
                  {row[i]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {more && (
        <p className="sticky left-0 w-max px-4 py-2.5 text-[12px] text-[var(--color-graphite)]">
          只显示了前 {SHOWN_ROWS} 行
        </p>
      )}
    </>
  );
}
