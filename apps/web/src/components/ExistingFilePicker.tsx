import { characterPath, type FileEntry, SHARED_PLACE } from '@eku-pi/shared';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type PlacedFile, thumbUrl } from '../api/files.js';
import type { Where } from '../pages/files/places.js';
import { sorted } from '../pages/files/sorting.js';
import { hasThumb } from './file-kinds.js';
import { FileFace, FolderWay, factsOf, iconOf, useFolder } from './files.js';
import { Button } from './ui/button.js';
import { Modal } from './ui/dialog.js';
import { EmptyState, InlineBanner, SkeletonRows } from './ui/status.js';
import { CheckMark } from './ui/toggle.js';

const ROW =
  'relative flex items-center gap-2.5 w-full px-4 py-1.5 text-left text-[13px] leading-5 -outline-offset-2 cursor-pointer transition-colors hover:bg-[var(--color-veil)]';

/** Tells files of both places apart. */
const keyOf = ({ place, path }: PlacedFile) => characterPath(place, path);

function RowContent({ entry, src }: { entry: FileEntry; src: string | null }) {
  const facts = factsOf(entry);
  return (
    <>
      <span className="shrink-0 grid place-items-center size-9 overflow-hidden rounded-[var(--radius-control)] bg-[var(--color-inset)]">
        <FileFace src={src} icon={iconOf(entry)} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium [overflow-wrap:anywhere]">{entry.name}</span>
        {facts && (
          <span className="block text-[12px] leading-4 tabular-nums text-[var(--color-graphite)]">
            {facts}
          </span>
        )}
      </span>
    </>
  );
}

/** What is in one folder of a place, or why it cannot be shown. */
function FolderRows({
  place,
  listing: { data, error, refetch },
  chosen,
  onOpen,
  onToggle,
}: {
  place: string;
  listing: ReturnType<typeof useFolder>;
  chosen: readonly PlacedFile[];
  onOpen: (where: Where) => void;
  onToggle: (file: PlacedFile) => void;
}) {
  if (error) {
    return (
      <div className="p-4">
        <InlineBanner
          tone="destructive"
          title="打不开这个文件夹"
          detail={error.message}
          action={<Button onClick={() => void refetch()}>重试</Button>}
        />
      </div>
    );
  }
  if (data === undefined) {
    return (
      <div className="p-4">
        <SkeletonRows rows={4} />
      </div>
    );
  }
  const row = (entry: FileEntry): ReactNode => {
    // While another folder loads, these are still the entries of the one before.
    const way = [...data.folder, entry.name];
    if (entry.isDirectory) {
      return (
        <button type="button" className={ROW} onClick={() => onOpen({ place, way })}>
          <RowContent entry={entry} src={null} />
          <ChevronRight
            className="shrink-0 w-4 h-4 text-[var(--color-faint)]"
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </button>
      );
    }
    const { byteLength, modifiedAt } = entry;
    const file = { place, path: way.join('/'), byteLength, modifiedAt };
    const checked = chosen.some((f) => keyOf(f) === keyOf(file));
    return (
      <label
        className={`${ROW} has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--color-ring)]`}
      >
        <input
          type="checkbox"
          className="sr-only"
          checked={checked}
          onChange={() => onToggle(file)}
        />
        <RowContent
          entry={entry}
          src={hasThumb(entry.name) ? thumbUrl(place, file.path, 96, modifiedAt) : null}
        />
        <CheckMark checked={checked} />
      </label>
    );
  };
  return (
    <ul>
      {sorted(data.entries, { key: 'name', descending: false }).map((entry) => (
        <li key={entry.name}>{row(entry)}</li>
      ))}
      {data.more > 0 && (
        <li className="px-4 py-2 text-[12px] text-[var(--color-graphite)]">
          还有 {data.more} 项没有列出
        </li>
      )}
    </ul>
  );
}

/** A window to pick files the character can read, the shared ones and the chat's own in one list. */
export function ExistingFilePicker({
  entityId,
  onChosen,
  onClose,
}: {
  entityId: string;
  onChosen: (files: PlacedFile[]) => void;
  onClose: () => void;
}) {
  /** The open folder. null is the start, with what is at the top of both places. */
  const [at, setAt] = useState<Where | null>(null);
  const [chosen, setChosen] = useState<readonly PlacedFile[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  /** How far the start was scrolled when a folder was opened from it. */
  const startRef = useRef(0);
  const wayIn = (place: string) => (at?.place === place ? at.way : []);
  const shared = useFolder(SHARED_PLACE, wayIn(SHARED_PLACE));
  const own = useFolder(entityId, wayIn(entityId));
  const places = [
    { id: SHARED_PLACE, name: '共享区域', listing: shared },
    { id: entityId, name: '工作区', listing: own },
  ];
  // The start stays on show until the first folder is there.
  const opened = places.find(
    ({ id, listing }) => id === at?.place && listing.data?.folder.length !== 0,
  );
  const shown = opened && [opened.id, ...(opened.listing.data?.folder ?? [])].join('/');
  // The row that was clicked for a folder is gone.
  useEffect(() => {
    listRef.current?.scrollTo(0, shown === undefined ? startRef.current : 0);
    listRef.current?.focus({ preventScroll: true });
  }, [shown]);

  const rowsOf = ({ id, listing }: (typeof places)[number]) => (
    <FolderRows
      place={id}
      listing={listing}
      chosen={chosen}
      onOpen={(to) => {
        if (opened === undefined) startRef.current = listRef.current?.scrollTop ?? 0;
        setAt(to);
      }}
      onToggle={(file) => {
        const others = chosen.filter((f) => keyOf(f) !== keyOf(file));
        setChosen(others.length < chosen.length ? others : [...chosen, file]);
      }}
    />
  );
  const listed = (): ReactNode => {
    // Only the workspace's own listing tells it, and it holds for the shared files too.
    if (own.data?.access === 'off') {
      return (
        <div className="p-4">
          <InlineBanner
            tone="warning"
            title="角色没有打开工作区，共享区域的文件也用不了"
            detail="在角色设定的「能力」里打开。"
          />
        </div>
      );
    }
    if (opened) {
      return opened.listing.data?.entries.length === 0 ? (
        <EmptyState title="空文件夹" />
      ) : (
        <div className="py-1.5">{rowsOf(opened)}</div>
      );
    }
    // Together, so that nothing moves away under the hand.
    if (places.some(({ listing }) => listing.isPending)) {
      return (
        <div className="p-4">
          <SkeletonRows rows={4} />
        </div>
      );
    }
    const filled = places.filter(
      ({ listing: { data, error } }) => error || (data && data.entries.length > 0),
    );
    if (filled.length === 0) return <EmptyState title="还没有文件" />;
    return filled.map((place) => (
      <section key={place.id} aria-label={place.name} className="pb-1.5">
        <h3 className="sticky top-0 z-10 px-4 pt-3 pb-1.5 bg-[var(--color-paper)] text-[12px] leading-[18px] text-[var(--color-graphite)]">
          {place.name}
        </h3>
        {rowsOf(place)}
      </section>
    ));
  };

  return (
    <Modal
      label="选择已有文件"
      onClose={onClose}
      className="flex-col w-full max-w-[480px] h-full max-h-[560px]"
    >
      {(close) => (
        <>
          <div className="shrink-0 px-4 py-3 space-y-1.5">
            <h2 className="text-[15px] leading-5 font-medium">选择已有文件</h2>
            {at && opened && (
              <FolderWay
                root={opened.name}
                way={at.way}
                onOpen={(way) => setAt(way.length === 0 ? null : { place: at.place, way })}
              />
            )}
          </div>
          <div
            ref={listRef}
            tabIndex={-1}
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain border-y border-[var(--color-hairline)] outline-none"
          >
            {listed()}
          </div>
          <div className="shrink-0 flex justify-end gap-2 px-4 py-3">
            <Button onClick={close}>取消</Button>
            <Button
              variant="primary"
              disabled={chosen.length === 0}
              onClick={() => {
                // First, so that the focus can go on to where the files went.
                close();
                onChosen([...chosen]);
              }}
            >
              {chosen.length > 1 ? `添加 ${chosen.length} 个文件` : '添加'}
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}
