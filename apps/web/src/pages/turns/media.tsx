import type { MediaDetailDto, TranscriptMedia } from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Images, Play, X } from 'lucide-react';
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { Button, LinkButton } from '../../components/ui/button.js';
import { formatBytes } from '../format.js';
import { sizeText } from '../media/media-view.js';
import { splitDescription } from './chat-batch.js';

/** The media the shown texts name, by the 8 characters behind their `#`. */
export const MediaContext = createContext<Readonly<Record<string, TranscriptMedia>>>({});

export function useMedia(ref: string | null): TranscriptMedia | undefined {
  const media = useContext(MediaContext);
  return ref === null ? undefined : media[ref];
}

/** A stored picture or video and the text that went with it. */
interface Shown {
  contentId: string;
  video: boolean;
  /** What it is, as the chat calls it: 图片, 表情, 视频. */
  noun: string;
  text: string;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-[var(--color-graphite)]">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function Words({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-[12px] leading-[18px] text-[var(--color-graphite)]">{label}</h3>
      <p className="mt-0.5 leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</p>
    </section>
  );
}

/**
 * The file large in a frame, with what is known about it in a column that scrolls on its own.
 * Escape, the close button and the area around the frame close it.
 */
function MediaViewer({ contentId, video, noun, text, onClose }: Shown & { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    closeRef.current?.focus();
  }, []);
  const { data: detail } = useQuery({
    queryKey: ['media', contentId],
    queryFn: () => apiFetch<MediaDetailDto>(`/api/media/${contentId}`),
  });
  const close = () => {
    // Gives the focus back to the picture, which removing the dialog alone does not.
    ref.current?.close();
    onClose();
  };
  const file = `/api/media/${contentId}/file`;
  const { description, ocr } = splitDescription(text);
  const words = description || detail?.description?.text;
  const size = detail && sizeText(detail);
  return (
    <dialog
      ref={ref}
      aria-label={`查看${noun}`}
      onClose={onClose}
      className="fixed inset-0 m-0 size-full max-w-none max-h-none p-3 md:p-8 open:flex items-center justify-center bg-transparent text-[13px] text-[var(--color-ink)] backdrop:bg-black/40"
    >
      <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        onClick={close}
        className="absolute inset-0 cursor-default"
      />
      <div className="relative flex flex-col md:flex-row size-full max-w-[1280px] max-h-[900px] overflow-hidden rounded-[var(--radius-overlay)] bg-[var(--color-paper)] shadow-overlay animate-popover-enter">
        <div className="flex-1 min-h-0 min-w-0 flex items-center justify-center p-3 md:p-5 bg-[var(--color-inset)]">
          {video ? (
            <video
              controls
              preload="metadata"
              src={file}
              className="max-w-full max-h-full rounded-[var(--radius-control)]"
            >
              <track kind="captions" />
            </video>
          ) : (
            <img
              src={file}
              alt={words ?? noun}
              className="max-w-full max-h-full object-contain rounded-[var(--radius-control)]"
            />
          )}
        </div>
        <aside className="flex flex-col shrink-0 min-h-0 max-h-[45%] md:max-h-none md:w-[320px] border-t md:border-t-0 md:border-l border-[var(--color-hairline)]">
          <div className="shrink-0 flex items-center justify-between gap-2 h-12 pl-4 pr-2.5">
            <h2 className="font-medium">{noun}</h2>
            <Button
              ref={closeRef}
              size="icon"
              variant="ghost"
              aria-label="关闭"
              title="关闭"
              onClick={close}
            >
              <X className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>
          </div>
          <div
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling area has to be reachable by keyboard
            tabIndex={0}
            className="flex-1 min-h-0 overflow-y-auto px-4 pb-4 space-y-4"
          >
            <Words label="描述">
              {words || <span className="text-[var(--color-faint)]">还没有描述</span>}
            </Words>
            {ocr && <Words label="图上文字">{ocr}</Words>}
            {detail && (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 pt-4 border-t border-[var(--color-hairline)]">
                {size && <Fact label={video ? '尺寸和时长' : '尺寸'}>{size}</Fact>}
                <Fact label="大小">{formatBytes(detail.byteSize)}</Fact>
                <Fact label="格式">{detail.mimeType}</Fact>
                {detail.sticker && (
                  <Fact label="表情包">
                    {detail.sticker.packName} / {detail.sticker.shortCode}
                  </Fact>
                )}
                <Fact label="编号">#{contentId.slice(0, 8)}</Fact>
              </dl>
            )}
          </div>
          <div className="shrink-0 flex flex-wrap gap-2 px-4 py-3 border-t border-[var(--color-hairline)]">
            <LinkButton href={`#/media/${contentId}`}>
              <Images className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
              在媒体库中查看
            </LinkButton>
            <LinkButton href={file} target="_blank" rel="noreferrer" variant="ghost">
              <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
              在新标签页打开
            </LinkButton>
          </div>
        </aside>
      </div>
    </dialog>
  );
}

/** A picture or a video's first frame; a click opens it large with its description. */
export function MediaThumb({ small = false, ...shown }: Shown & { small?: boolean }) {
  const { contentId, video, noun, text } = shown;
  const [open, setOpen] = useState(false);
  const height = small ? 'h-28' : 'h-48';
  return (
    <>
      <button
        type="button"
        title={text || undefined}
        aria-label={text ? `查看${noun}：${text}` : `查看${noun}`}
        onClick={() => setOpen(true)}
        className="relative block shrink-0 max-w-full rounded-[var(--radius-control)] overflow-hidden bg-[var(--color-inset)] cursor-zoom-in"
      >
        {video ? (
          <>
            <video
              muted
              playsInline
              preload="metadata"
              tabIndex={-1}
              // The time makes Safari draw a frame before anything plays.
              src={`/api/media/${contentId}/file#t=0.1`}
              className={`${height} max-w-full w-auto object-contain pointer-events-none`}
            />
            <span className="absolute inset-0 grid place-items-center">
              <span className="grid place-items-center size-10 rounded-full bg-black/60 text-white">
                <Play
                  className="w-4 h-4 ml-0.5 fill-current"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              </span>
            </span>
          </>
        ) : (
          <img
            src={`/api/media/${contentId}/thumb?size=${small ? 256 : 512}`}
            alt=""
            loading="lazy"
            className={`${height} max-w-full w-auto object-contain`}
          />
        )}
      </button>
      {open && <MediaViewer {...shown} onClose={() => setOpen(false)} />}
    </>
  );
}
