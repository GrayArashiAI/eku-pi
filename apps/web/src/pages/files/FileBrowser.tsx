import { characterPath } from '@eku-pi/shared';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, FileUp, FolderUp, Plus, Upload, X } from 'lucide-react';
import {
  type DragEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { archiveUrl, fileUrl, folderOf, searchFiles, startDownload } from '../../api/files.js';
import type { EntityRow } from '../../api/responses.js';
import { FILES_KEY, FolderWay, useFolder } from '../../components/files.js';
import { MenuButton, type MenuItem } from '../../components/menu.js';
import { Button, LinkButton } from '../../components/ui/button.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import type { useSearchText } from '../../components/use-search-text.js';
import type { NavKey } from '../../nav.js';
import { attachExisting } from '../turns/draft.js';
import { ActionWindow, type Asking } from './ActionWindow.js';
import { DragHint } from './DragHint.js';
import { goalOf, type Over, paneGoalOf } from './drag.js';
import type { Entries } from './entries.js';
import { FileGrid } from './FileGrid.js';
import { FileList } from './FileList.js';
import { type Dropped, droppedFiles, pickedFiles } from './incoming.js';
import { Preview, usePreview } from './Preview.js';
import {
  type FileItem,
  folderText,
  itemsIn,
  type Place,
  targetOf,
  type Where,
  wayOf,
} from './places.js';
import { extendedTo, NOTHING, toggled } from './selection.js';
import { readSorting, type Sorting, sorted, sortingText } from './sorting.js';
import { Toolbar, type View } from './Toolbar.js';
import type { Notice, Transfer } from './transfer.js';
import { NamesTaken, UploadLine } from './Uploads.js';
import { dismissTaken, forgetOutcome, outcomeNotice, type useUploads } from './upload-batch.js';

/** The order and the look of the files on this device. */
const SORT_KEY = 'eku-pi:files-sort';
const VIEW_KEY = 'eku-pi:files-view';

/** Servers and proxies refuse longer addresses, and the address of a zip names all that is in it. */
const MAX_ADDRESS = 8000;

/** Whether a menu, a list of choices or a window has the keys. */
const isCovered = () =>
  document.querySelector('dialog[open], [role="menu"], [role="listbox"]') !== null;

const isTyping = (at: EventTarget | null) =>
  at instanceof Element && at.closest('input:not([type="checkbox"]), textarea') !== null;

function NoticeBanner({
  notice: { to, ...banner },
  here,
  onGo,
  onClose,
}: {
  notice: Notice;
  /** The open folder, which needs no way to itself. */
  here: string;
  onGo: (to: Where) => void;
  onClose: () => void;
}) {
  return (
    <InlineBanner
      {...banner}
      action={
        <div className="flex items-center gap-1">
          {to && targetOf(to) !== here && (
            <Button size="sm" onClick={() => onGo(to)}>
              打开文件夹
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="!px-1 pointer-coarse:!px-2"
            aria-label="关闭提示"
            title="关闭提示"
            onClick={onClose}
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </div>
      }
    />
  );
}

/** One folder of a place, or what a search finds in all of them, with everything to do there. */
export function FileBrowser({
  place,
  places,
  way,
  search,
  said,
  onSay,
  uploads,
  onUpload,
  over,
  moving,
  onDrag,
  onOpen,
  onBack,
  onNavigate,
}: {
  place: Place;
  places: readonly Place[];
  way: readonly string[];
  search: ReturnType<typeof useSearchText>;
  /** What came of the last action. */
  said: Notice | null;
  onSay: (notice: Notice | null) => void;
  uploads: ReturnType<typeof useUploads>;
  onUpload: (incoming: Dropped | Promise<Dropped>, to: Where) => void;
  over: Over | null;
  /** What was dropped on a folder is on its way there. */
  moving: Transfer | null;
  onDrag: (e: DragEvent, items: readonly FileItem[]) => void;
  onOpen: (where: Where) => void;
  /** To the list of places, on a phone. */
  onBack: () => void;
  onNavigate: (tab: NavKey, target?: string) => void;
}) {
  const qc = useQueryClient();
  const paneRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const folderPickerRef = useRef<HTMLInputElement>(null);
  const [sorting, setSorting] = useState(() => readSorting(localStorage.getItem(SORT_KEY)));
  const [view, setView] = useState<View>(() =>
    localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list',
  );
  const [selection, setSelection] = useState(NOTHING);
  /** What is asked about, and the place it is in. */
  const [asked, setAsked] = useState<{ asking: Asking; about: Place } | null>(null);
  const preview = usePreview();

  const where = targetOf({ place: place.id, way });
  const nameOfPlace = (id: string) => places.find((p) => p.id === id)?.name ?? '';
  const { outcome } = uploads;
  const notice = outcome
    ? outcomeNotice(
        outcome,
        targetOf(outcome.to) === where
          ? null
          : folderText(nameOfPlace(outcome.to.place), outcome.to.way),
      )
    : said;
  const [seen, setSeen] = useState({ where, text: search.text });
  if (seen.where !== where || seen.text !== search.text) {
    setSeen({ where, text: search.text });
    // What is not shown is not ticked either.
    setSelection(NOTHING);
    // It was about what is no longer shown.
    if (seen.where !== where) setAsked(null);
  }
  // Files that arrived in sight are nothing to tell of in the next folder.
  useEffect(() => {
    if (outcome && notice === null) forgetOutcome();
  }, [outcome, notice]);

  const folderQ = useFolder(place.id, way);
  const isSearching = search.text !== '';
  const searchQ = useQuery({
    queryKey: [FILES_KEY, place.id, 'search', search.text],
    queryFn: async () => ({
      place: place.id,
      text: search.text,
      ...(await searchFiles(place.id, search.text)),
    }),
    enabled: isSearching,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: true,
  });
  // While something loads, what was there before stays, unless it belongs to another place.
  const folder = folderQ.data?.place === place.id ? folderQ.data : undefined;
  const found = searchQ.data?.place === place.id ? searchQ.data : undefined;
  const { error, isPlaceholderData, refetch } = isSearching ? searchQ : folderQ;
  const items = useMemo(() => {
    const listed = isSearching ? found?.entries : folder && itemsIn(folder.folder, folder.entries);
    return listed && sorted(listed, sorting);
  }, [isSearching, found, folder, sorting]);
  const files = useMemo(() => items?.filter((item) => !item.isDirectory) ?? [], [items]);
  const selected = items?.filter((item) => selection.paths.has(item.path)) ?? [];
  const isAll = selected.length > 0 && selected.length === items?.length;

  // Another folder starts at its top. The row that was clicked for it is gone, and so is the one
  // of a file that was deleted or got another name.
  const shown = isSearching ? found && `?${found.text}` : folder?.folder.join('/');
  const hasWindow = preview.opened !== null || asked !== null || uploads.asking !== null;
  useEffect(() => {
    if (shown !== undefined) listRef.current?.scrollTo(0, 0);
  }, [shown]);
  useEffect(() => {
    if (shown === undefined || hasWindow || document.activeElement !== document.body) return;
    listRef.current?.focus({ preventScroll: true });
  }, [shown, hasWindow]);

  const goTo = (to: Where) => {
    onSay(null);
    // The folder may be the one that is open under the results.
    search.clear();
    onOpen(to);
  };
  const ask = (asking: Asking, about = place) => {
    onSay(null);
    setAsked({ asking, about });
  };
  const sort = (next: Sorting) => {
    setSorting(next);
    localStorage.setItem(SORT_KEY, sortingText(next));
  };

  const canAdd = uploads.running === null && folderQ.isSuccess && !folderQ.isPlaceholderData;
  const add = (incoming: Dropped | Promise<Dropped>) =>
    onUpload(incoming, { place: place.id, way });

  const open = (item: FileItem) => {
    if (item.isDirectory) goTo({ place: place.id, way: wayOf(item.path) });
    else preview.show(place.id, item);
  };
  const download = async (chosen: readonly FileItem[]) => {
    onSay(null);
    const [first] = chosen;
    const url =
      chosen.length === 1 && first && !first.isDirectory
        ? fileUrl(place.id, first.path, { download: true })
        : archiveUrl(
            place.id,
            chosen.map((item) => item.path),
          );
    if (url.length > MAX_ADDRESS) {
      onSay({
        tone: 'warning',
        title: '选中的太多，不能一次打包下载',
        detail: '请分几次下载，或者下载它们所在的文件夹。',
      });
      return;
    }
    try {
      await startDownload(url);
    } catch (err) {
      onSay({ tone: 'destructive', title: '下载失败', detail: (err as Error).message });
    }
  };
  const copyPath = async (item: FileItem) => {
    const path = characterPath(place.id, item.path);
    try {
      await navigator.clipboard.writeText(path);
      onSay({ tone: 'success', title: `已复制 ${path}` });
    } catch {
      // Only a page served over HTTPS or from localhost has a clipboard.
      onSay({ tone: 'info', title: `浏览器不让这个页面复制，路径是 ${path}` });
    }
  };
  const attach = (chat: EntityRow, { path, byteLength, modifiedAt }: FileItem) => {
    if (attachExisting(chat.id, [{ place: place.id, path, byteLength, modifiedAt }])) {
      onNavigate('turns', chat.id);
      return;
    }
    onSay({
      tone: 'warning',
      title: `「${chat.targetLabel}」的后台消息正在发送，发完才能再添加文件`,
    });
  };
  const { chat } = place;
  const canAttach = chat === null || (chat.enabled && folder?.access !== 'off');

  const menuOf = (item: FileItem): Array<MenuItem | false> => [
    { label: item.isDirectory ? '打开' : '预览', onSelect: () => open(item) },
    { label: '下载', onSelect: () => void download([item]) },
    { label: '重命名…', onSelect: () => ask({ kind: 'rename', item }) },
    { label: '移动到…', onSelect: () => ask({ kind: 'move', items: [item] }) },
    { label: '复制到…', onSelect: () => ask({ kind: 'copy', items: [item] }) },
    { label: '复制路径', onSelect: () => void copyPath(item) },
    !item.isDirectory &&
      canAttach && {
        label: chat === null ? '添加到后台消息…' : '添加到后台消息',
        onSelect: () => (chat === null ? ask({ kind: 'attach', item }) : attach(chat, item)),
      },
    { label: '删除…', onSelect: () => ask({ kind: 'delete', items: [item] }) },
  ];

  const pickAll = () =>
    setSelection({ paths: new Set(items?.map((item) => item.path)), anchor: null });

  // On a phone the files stand hidden behind the list of places.
  const hasInput = () =>
    !isCovered() && paneRef.current?.checkVisibility({ visibilityProperty: true }) === true;
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || isTyping(e.target) || !hasInput()) return;
    if (e.key === 'Escape' && selected.length > 0) setSelection(NOTHING);
    else if (e.key.toLowerCase() === 'a' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      pickAll();
    }
  });
  const onPaste = useEffectEvent((e: ClipboardEvent) => {
    const pasted = e.clipboardData;
    // A copied table or paragraph brings a picture of itself along with its text.
    if (!pasted?.types.includes('Files') || pasted.types.includes('text/plain')) return;
    if (!canAdd || isTyping(e.target) || !hasInput()) return;
    e.preventDefault();
    add(droppedFiles(pasted));
  });
  useEffect(() => {
    const keys = (e: KeyboardEvent) => onKey(e);
    const paste = (e: ClipboardEvent) => onPaste(e);
    window.addEventListener('keydown', keys);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('keydown', keys);
      window.removeEventListener('paste', paste);
    };
  }, []);

  const entries: Entries = {
    place: place.id,
    items: items ?? [],
    selected: selection.paths,
    onOpenFolder: isSearching
      ? (item) => goTo({ place: place.id, way: wayOf(folderOf(item.path)) })
      : null,
    onOpen: open,
    onPick: (item, range) =>
      setSelection((now) =>
        range
          ? extendedTo(now, item.path, items?.map(({ path }) => path) ?? [])
          : toggled(now, item.path),
      ),
    onDrag: (item, e) => onDrag(e, selection.paths.has(item.path) ? selected : [item]),
    menuOf,
  };

  const listing = (): ReactNode => {
    if (items === undefined) {
      return (
        !error && (
          <div className="p-3 md:p-4">
            <SkeletonRows rows={5} />
          </div>
        )
      );
    }
    if (items.length === 0) {
      return isSearching ? (
        <EmptyState title="没有找到这个名字的文件" />
      ) : (
        <EmptyState
          title={folder?.folder.length === 0 ? '还没有文件' : '空文件夹'}
          description="把文件或文件夹拖到这里或粘贴，也可以点「上传」。"
        />
      );
    }
    return view === 'list' ? (
      <FileList
        key={shown}
        entries={entries}
        sorting={sorting}
        onSort={sort}
        onPickAll={() => (isAll ? setSelection(NOTHING) : pickAll())}
      />
    ) : (
      <FileGrid key={shown} entries={entries} />
    );
  };
  const leftOut = isSearching
    ? found?.more && `只列出了前 ${found.entries.length} 个，把名字写完整一些可以找得更准。`
    : folder && folder.more > 0 && `还有 ${folder.more} 项没有列出。`;

  return (
    <>
      <div
        ref={paneRef}
        {...(canAdd && paneGoalOf({ place: place.id, way }))}
        className="@container relative flex flex-1 min-w-0 min-h-0 flex-col"
      >
        <DragHint over={over} moving={moving} places={places} />

        <div className="shrink-0 px-3 md:px-4 py-2.5 space-y-2.5 border-b border-[var(--color-hairline)]">
          <div className="flex items-start gap-2">
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden shrink-0 -ml-1 mr-1"
              aria-label="返回位置列表"
              onClick={onBack}
            >
              <ArrowLeft className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
            </Button>
            <div className="flex-1 min-w-0 flex items-center min-h-7 pointer-coarse:min-h-9">
              <FolderWay
                root={place.name}
                way={way}
                onOpen={(to) => goTo({ place: place.id, way: to })}
                goalOf={(to) => goalOf({ place: place.id, way: to })}
              />
            </div>
            <div className="shrink-0 flex items-center gap-1.5">
              <MenuButton
                label="新建"
                align="right"
                items={[
                  { label: '文件夹…', onSelect: () => ask({ kind: 'folder' }) },
                  { label: '文本文件…', onSelect: () => ask({ kind: 'text' }) },
                ]}
              >
                <Plus className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
                新建
              </MenuButton>
              <input
                ref={pickerRef}
                type="file"
                multiple
                tabIndex={-1}
                aria-hidden="true"
                className="hidden"
                onChange={(e) => {
                  add(pickedFiles(e.target.files ?? []));
                  e.target.value = '';
                }}
              />
              <input
                ref={folderPickerRef}
                type="file"
                webkitdirectory=""
                tabIndex={-1}
                aria-hidden="true"
                className="hidden"
                onChange={(e) => {
                  add(pickedFiles(e.target.files ?? []));
                  e.target.value = '';
                }}
              />
              <MenuButton
                label="上传"
                variant="primary"
                align="right"
                title="上传，也可以直接拖进来或粘贴"
                disabled={!canAdd}
                items={[
                  {
                    label: '上传文件',
                    icon: FileUp,
                    onSelect: () => pickerRef.current?.click(),
                  },
                  {
                    label: '上传文件夹',
                    icon: FolderUp,
                    onSelect: () => folderPickerRef.current?.click(),
                  },
                ]}
              >
                <Upload className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
                上传
              </MenuButton>
            </div>
          </div>
          <Toolbar
            place={place.id}
            search={search}
            sorting={sorting}
            onSort={sort}
            view={view}
            onView={(next) => {
              setView(next);
              localStorage.setItem(VIEW_KEY, next);
            }}
            selected={selected}
            isAll={isAll}
            actions={[
              { label: '下载', onSelect: () => void download(selected) },
              { label: '移动', onSelect: () => ask({ kind: 'move', items: selected }) },
              { label: '复制', onSelect: () => ask({ kind: 'copy', items: selected }) },
              { label: '删除', onSelect: () => ask({ kind: 'delete', items: selected }) },
            ]}
            onSelectAll={pickAll}
            onClear={() => setSelection(NOTHING)}
          />
          {chat !== null && folder?.access === 'off' && (
            <InlineBanner
              tone="warning"
              title="角色没有打开工作区，用不了这里的文件"
              detail="在角色设定的「能力」里打开。"
              action={
                <LinkButton href={`#/personas/${chat.personaId}/abilities`}>去角色设定</LinkButton>
              }
            />
          )}
          {notice && (
            <NoticeBanner notice={notice} here={where} onGo={goTo} onClose={() => onSay(null)} />
          )}
        </div>

        <div
          ref={listRef}
          tabIndex={-1}
          className={`relative flex-1 min-h-0 overflow-y-auto overscroll-contain outline-none transition-opacity duration-100 ${
            isPlaceholderData && items ? 'opacity-60' : ''
          }`}
        >
          {error && (
            <div className="p-3 md:p-4">
              <InlineBanner
                tone="destructive"
                title={isSearching ? '搜索失败' : '打不开这个文件夹'}
                detail={error.message}
                action={<Button onClick={() => void refetch()}>重试</Button>}
              />
            </div>
          )}
          {listing()}
          {items && leftOut && (
            <p className="px-4 py-3 text-[12px] text-[var(--color-graphite)]">{leftOut}</p>
          )}
        </div>

        {uploads.running && <UploadLine {...uploads.running} />}
      </div>

      {/* Outside the pane, which would take a file that is dropped on one of the windows. */}
      {preview.opened && (
        <Preview
          preview={preview}
          opened={preview.opened}
          files={preview.opened.place === place.id ? files : []}
          onDelete={(item, instead) =>
            ask(
              { kind: 'delete', items: [item], instead },
              // The browser's back can have led to another place under a text with changes.
              places.find((p) => p.id === preview.opened?.place),
            )
          }
          onSaved={() => qc.invalidateQueries({ queryKey: [FILES_KEY] })}
        />
      )}
      {uploads.asking && (
        <NamesTaken
          batch={uploads.asking}
          placeName={nameOfPlace(uploads.asking.to.place)}
          onAnswer={uploads.answer}
          onClose={dismissTaken}
        />
      )}
      {asked && (
        <ActionWindow
          asking={asked.asking}
          place={asked.about}
          places={places}
          way={way}
          onNotice={(next) => {
            onSay(next);
            setSelection(NOTHING);
          }}
          onMade={search.clear}
          onWrite={(item) => preview.write(place.id, item)}
          onDeleted={(instead) => {
            setSelection(NOTHING);
            if (preview.opened === null) return;
            if (instead) preview.show(asked.about.id, instead);
            else preview.close();
          }}
          onAttach={attach}
          onClose={() => setAsked(null)}
        />
      )}
    </>
  );
}
