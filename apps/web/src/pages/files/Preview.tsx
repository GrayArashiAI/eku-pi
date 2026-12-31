import type { FileEntry } from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Download, ExternalLink, Pencil, X } from 'lucide-react';
import {
  type ComponentProps,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { fileUrl, folderOf, shownUrl } from '../../api/files.js';
import { useDetailPane } from '../../components/DetailPane.js';
import { neighbours } from '../../components/detail-pane.js';
import { type FileKind, kindOf } from '../../components/file-kinds.js';
import { FILES_KEY, factsOf } from '../../components/files.js';
import { Button, LinkButton } from '../../components/ui/button.js';
import { Modal } from '../../components/ui/dialog.js';
import { InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import { Question } from './dialogs.js';
import type { FileItem } from './places.js';
import { DataTable, Lines, NoPreview, Picture, Stage } from './preview-bodies.js';
import { TextEditor, type TextVersion } from './TextEditor.js';
import { decodeText, indentedJson, type LoadedText, readText } from './texts.js';

const MarkdownView = lazy(async () => ({
  default: (await import('./MarkdownView.js')).MarkdownView,
}));

export interface Opened {
  place: string;
  item: FileItem;
  /** The text that is edited; null while the file is only shown. */
  editing: TextVersion | null;
}

/** The file that is open over the page. The browser's back closes it, unless that loses a change. */
export function usePreview() {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  /** What waits for a yes to losing the changes. */
  const [leaving, setLeaving] = useState<'window' | 'editor' | null>(null);
  const pane = useDetailPane({
    beside: false,
    onClose: () => (unsaved ? setLeaving('window') : setOpened(null)),
  });
  const stopEditing = () => {
    setUnsaved(false);
    setLeaving(null);
    setOpened((now) => now && { ...now, editing: null });
  };
  return {
    opened,
    leaving,
    setUnsaved,
    show: (place: string, item: FileItem) => {
      setOpened({ place, item, editing: null });
      pane.show();
    },
    /** Opens a file that was made just now, to write into it. */
    write: (place: string, item: FileItem) => {
      const content = decodeText(new Uint8Array(), false);
      setOpened({
        place,
        item,
        editing: content && { content, modifiedAt: item.modifiedAt },
      });
      pane.show();
    },
    edit: (version: TextVersion) => setOpened((now) => now && { ...now, editing: version }),
    /** What saving a text changed about the open file. */
    update: (facts: Partial<FileEntry>) =>
      setOpened((now) => now && { ...now, item: { ...now.item, ...facts } }),
    /** Closes the window; false when the changes have to be asked about first. */
    close: () => {
      if (unsaved) setLeaving('window');
      else pane.close();
      return !unsaved;
    },
    leaveEditor: () => (unsaved ? setLeaving('editor') : stopEditing()),
    stay: () => {
      setLeaving(null);
      // The browser's back has used up its entry, and is to ask the next time too.
      pane.show();
    },
    loseChanges: () => {
      const all = leaving === 'window';
      if (all) pane.close();
      stopEditing();
      if (all) setOpened(null);
    },
  };
}

const MEDIA: ReadonlySet<FileKind> = new Set(['picture', 'video', 'audio', 'pdf']);

/** Safari on a phone shows only the first page of a PDF inside another page. */
const showsPdf = () => navigator.pdfViewerEnabled && !matchMedia('(pointer: coarse)').matches;

function useText(place: string, { path, modifiedAt }: FileItem, enabled: boolean) {
  return useQuery({
    queryKey: [FILES_KEY, place, 'text', path, modifiedAt],
    queryFn: async () => ({ path, modifiedAt, ...(await readText(fileUrl(place, path))) }),
    enabled,
    // A file that changes while it is open does not blink.
    placeholderData: (before) => (before?.path === path ? before : undefined),
  });
}

function TextBody({
  place,
  item,
  loaded: { content, more },
  json,
  showsSource,
}: {
  place: string;
  item: FileItem;
  loaded: LoadedText;
  /** The JSON with its lines, when the file is one. */
  json: string | null;
  showsSource: boolean;
}) {
  if (content === null) {
    return (
      <NoPreview
        title="这个文件不能预览"
        download={fileUrl(place, item.path, { download: true })}
      />
    );
  }
  const { text } = content;
  const kind = kindOf(item.name);
  return (
    <div
      data-scroll-area
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling area has to be reachable by keyboard
      tabIndex={0}
      className="size-full overflow-auto -outline-offset-2"
    >
      {more && (
        <p className="sticky left-0 px-4 py-2 bg-[var(--color-layer)] border-b border-[var(--color-hairline)] text-[12px] text-[var(--color-graphite)]">
          文件比较大，只显示了开头的 1 MB。
        </p>
      )}
      {text === '' ? (
        <p className="p-4 text-[var(--color-graphite)]">文件是空的。</p>
      ) : showsSource ? (
        <Lines text={text} />
      ) : kind === 'markdown' ? (
        <Suspense
          fallback={
            <div className="p-5">
              <SkeletonRows rows={4} />
            </div>
          }
        >
          <MarkdownView place={place} path={item.path} text={text} />
        </Suspense>
      ) : kind === 'table' ? (
        <DataTable text={text} separator={/\.tsv$/i.test(item.name) ? '\t' : ','} />
      ) : (
        <Lines text={json ?? text} />
      )}
    </div>
  );
}

function MediaBody({ place, item, kind }: { place: string; item: FileItem; kind: FileKind }) {
  const [broken, setBroken] = useState(false);
  const url = shownUrl(place, item.path, item.modifiedAt);
  const onError = () => setBroken(true);
  if (broken) {
    return (
      <NoPreview
        title="浏览器打不开这个文件"
        download={fileUrl(place, item.path, { download: true })}
      />
    );
  }
  if (kind === 'picture') return <Picture src={url} name={item.name} onBroken={onError} />;
  if (kind === 'video') {
    return (
      <Stage>
        <video
          controls
          playsInline
          preload="metadata"
          src={url}
          onError={onError}
          className="max-w-full max-h-full rounded-[var(--radius-control)]"
        >
          <track kind="captions" />
        </video>
      </Stage>
    );
  }
  if (kind === 'audio') {
    return (
      <Stage>
        <audio
          controls
          preload="metadata"
          src={url}
          onError={onError}
          className="w-full max-w-[480px]"
        >
          <track kind="captions" />
        </audio>
      </Stage>
    );
  }
  return showsPdf() ? (
    <iframe title={item.name} src={url} className="block size-full border-0" />
  ) : (
    <Stage>
      <LinkButton href={url} target="_blank" rel="noreferrer">
        <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
        打开 PDF
      </LinkButton>
    </Stage>
  );
}

function HeadButton({
  label,
  children,
  ...button
}: ComponentProps<typeof Button> & { label: string; children: ReactNode }) {
  return (
    <Button {...button} size="icon" variant="ghost" aria-label={label} title={label}>
      {children}
    </Button>
  );
}

/** One file large over the page, with what is known about it and the way to the ones around it. */
export function Preview({
  preview,
  opened: { place, item: stored, editing },
  files,
  onDelete,
  onSaved,
}: {
  preview: ReturnType<typeof usePreview>;
  opened: Opened;
  /** The files of the shown list, in its order. */
  files: readonly FileItem[];
  /** `instead` is the file that opens in its place, so that several can go in a row. */
  onDelete: (item: FileItem, instead: FileItem | null) => void;
  onSaved: () => Promise<unknown>;
}) {
  const index = files.findIndex((file) => file.path === stored.path);
  const [lastIndex, setLastIndex] = useState(index);
  if (index >= 0 && index !== lastIndex) setLastIndex(index);
  // The list hears of a change first. A file that left it stays open.
  const item = files[index] ?? stored;
  const { previous, next } = neighbours(files, index, lastIndex);
  const kind = kindOf(item.name);
  const isMedia = MEDIA.has(kind);
  const readsText = !isMedia && kind !== 'archive';
  const textQ = useText(place, item, readsText);
  const content = textQ.data?.content;
  const [showsSource, setShowsSource] = useState(false);
  const jsonText =
    content && !textQ.data?.more && /\.json$/i.test(item.name) ? content.text : undefined;
  const json = useMemo(() => (jsonText === undefined ? null : indentedJson(jsonText)), [jsonText]);
  const hasSource = Boolean(content) && (kind === 'markdown' || kind === 'table' || json !== null);
  // Without the time of the last change nobody could tell that someone else wrote in between.
  const version =
    textQ.data && content && !textQ.data.more && textQ.data.modifiedAt !== null
      ? { content, modifiedAt: textQ.data.modifiedAt }
      : null;

  const closeRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const isEditing = editing !== null;
  useEffect(() => (fieldRef.current ?? closeRef.current)?.focus(), [isEditing]);

  const show = (to: FileItem | null) => {
    if (to !== null && !isEditing) preview.show(place, to);
  };
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    // A question stands over it.
    if (document.querySelectorAll('dialog[open]').length > 1) return;
    const at = e.target instanceof Element ? e.target : null;
    const area = at?.closest('[data-scroll-area]');
    // There the keys wind and scroll.
    if (at?.closest('video, audio') || (area && area.scrollWidth > area.clientWidth)) return;
    show(e.key === 'ArrowLeft' ? previous : next);
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const url = fileUrl(place, item.path);
  const folder = folderOf(item.path);
  return (
    <>
      <Modal
        label={item.name}
        onClose={() => {
          if (preview.close()) return;
          // Escape and the area around it have closed it already.
          closeRef.current?.closest('dialog')?.showModal();
          fieldRef.current?.focus();
        }}
        className="flex-col size-full max-w-[1280px] max-h-[900px]"
      >
        {(close) => (
          <>
            <header className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-2 pl-4 pr-2.5 py-2 border-b border-[var(--color-hairline)]">
              <div className="flex-1 min-w-[9rem]">
                <h2 className="truncate leading-5 font-medium" title={item.name}>
                  {item.name}
                </h2>
                <p className="truncate text-[12px] leading-4 tabular-nums text-[var(--color-graphite)]">
                  {[factsOf(item), folder].filter((part) => part !== '').join(' · ')}
                </p>
              </div>
              {hasSource && !isEditing && (
                <div className="max-sm:order-last max-sm:basis-full">
                  <SegmentedToggle
                    ariaLabel="怎么显示"
                    value={showsSource ? 'source' : 'preview'}
                    options={[
                      { value: 'preview', label: '预览' },
                      { value: 'source', label: '原文' },
                    ]}
                    onChange={(value) => setShowsSource(value === 'source')}
                  />
                </div>
              )}
              <div className="flex items-center gap-0.5">
                <HeadButton
                  label="上一个"
                  disabled={previous === null || isEditing}
                  onClick={() => show(previous)}
                >
                  <ChevronLeft className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                </HeadButton>
                <HeadButton
                  label="下一个"
                  disabled={next === null || isEditing}
                  onClick={() => show(next)}
                >
                  <ChevronRight className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                </HeadButton>
                <HeadButton ref={closeRef} label="关闭" onClick={close}>
                  <X className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                </HeadButton>
              </div>
            </header>
            {editing !== null ? (
              <TextEditor
                place={place}
                path={item.path}
                start={editing}
                fieldRef={fieldRef}
                onUnsaved={preview.setUnsaved}
                onSaved={(facts) => {
                  preview.update(facts);
                  return onSaved();
                }}
                onLeave={preview.leaveEditor}
              />
            ) : (
              <>
                <div className="flex-1 min-h-0">
                  {isMedia ? (
                    <MediaBody
                      key={`${item.path} ${item.modifiedAt}`}
                      place={place}
                      item={item}
                      kind={kind}
                    />
                  ) : !readsText ? (
                    <NoPreview
                      title="压缩包不能预览"
                      download={fileUrl(place, item.path, { download: true })}
                    />
                  ) : textQ.data ? (
                    <TextBody
                      key={`${item.path} ${showsSource}`}
                      place={place}
                      item={item}
                      loaded={textQ.data}
                      json={json}
                      showsSource={showsSource}
                    />
                  ) : (
                    <div className="p-4">
                      {textQ.error ? (
                        <InlineBanner
                          tone="destructive"
                          title="打不开这个文件"
                          detail={textQ.error.message}
                          action={<Button onClick={() => void textQ.refetch()}>重试</Button>}
                        />
                      ) : (
                        <SkeletonRows rows={6} />
                      )}
                    </div>
                  )}
                </div>
                <footer className="shrink-0 flex flex-wrap items-center gap-2 px-4 py-2.5 border-t border-[var(--color-hairline)]">
                  <LinkButton href={fileUrl(place, item.path, { download: true })} download>
                    <Download className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
                    下载
                  </LinkButton>
                  {isMedia && (
                    <LinkButton href={url} target="_blank" rel="noreferrer" variant="ghost">
                      <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
                      在新标签页打开
                    </LinkButton>
                  )}
                  {version && (
                    <Button variant="ghost" onClick={() => preview.edit(version)}>
                      <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
                      编辑
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    className="ml-auto"
                    onClick={() => onDelete(item, next ?? previous)}
                  >
                    删除
                  </Button>
                </footer>
              </>
            )}
          </>
        )}
      </Modal>
      {preview.leaving !== null && (
        <Question
          title="放弃没保存的改动？"
          description={`「${item.name}」会保持上次保存的内容。`}
          onClose={preview.stay}
        >
          {(close) => (
            <>
              <Button size="sm" onClick={close}>
                继续编辑
              </Button>
              <Button size="sm" variant="destructive" onClick={preview.loseChanges}>
                放弃改动
              </Button>
            </>
          )}
        </Question>
      )}
    </>
  );
}
