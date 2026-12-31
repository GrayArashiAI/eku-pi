import { characterPath, type FileEntry, SHARED_PLACE } from '@eku-pi/shared';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type PlacedFile, thumbUrl } from '../api/files.js';
import { sorted } from '../pages/files/sorting.js';
import { hasThumb } from './file-kinds.js';
import { FileFace, FolderWay, factsOf, iconOf, useFolder } from './files.js';
import { Button } from './ui/button.js';
import { Modal } from './ui/dialog.js';
import { EmptyState, InlineBanner, SkeletonRows } from './ui/status.js';
import { CheckMark, SegmentedToggle } from './ui/toggle.js';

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

/** A window to pick files the character can read, from any folders of the two places. */
export function ExistingFilePicker({
  entityId,
  onChosen,
  onClose,
}: {
  entityId: string;
  onChosen: (files: PlacedFile[]) => void;
  onClose: () => void;
}) {
  const [place, setPlace] = useState<string>(SHARED_PLACE);
  /** The open folder of each place. */
  const [ways, setWays] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [chosen, setChosen] = useState<readonly PlacedFile[]>([]);
  const placesRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const shared = useFolder(SHARED_PLACE, ways[SHARED_PLACE] ?? []);
  const own = useFolder(entityId, ways[entityId] ?? []);
  const { data, error, refetch } = place === SHARED_PLACE ? shared : own;
  const placeName = place === SHARED_PLACE ? '共享区域' : '工作区';
  const way = ways[place] ?? [];
  const open = (to: readonly string[]) => setWays({ ...ways, [place]: to });
  // While a folder loads, the entries of the one before stay on show, and are still in that one.
  const shown = data && `${place}/${data.folder.join('/')}`;
  // Another folder starts at its top. The row that was clicked for it is gone, while the choice of
  // the place stays under the hand.
  useEffect(() => {
    listRef.current?.scrollTo(0, 0);
    if (!placesRef.current?.contains(document.activeElement)) listRef.current?.focus();
  }, [shown]);

  const toggle = (file: PlacedFile) => {
    const others = chosen.filter((f) => keyOf(f) !== keyOf(file));
    setChosen(others.length < chosen.length ? others : [...chosen, file]);
  };
  const row = (entry: FileEntry): ReactNode => {
    const path = [...(data?.folder ?? []), entry.name].join('/');
    if (entry.isDirectory) {
      return (
        <button type="button" className={ROW} onClick={() => open(path.split('/'))}>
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
    const file = { place, path, byteLength, modifiedAt };
    const checked = chosen.some((f) => keyOf(f) === keyOf(file));
    return (
      <label
        className={`${ROW} has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--color-ring)]`}
      >
        <input
          type="checkbox"
          className="sr-only"
          checked={checked}
          onChange={() => toggle(file)}
        />
        <RowContent
          entry={entry}
          src={hasThumb(entry.name) ? thumbUrl(place, path, 96, modifiedAt) : null}
        />
        <CheckMark checked={checked} />
      </label>
    );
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
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <h2 className="text-[15px] leading-5 font-medium">选择已有文件</h2>
              <div ref={placesRef}>
                <SegmentedToggle
                  ariaLabel="文件在哪里"
                  value={place}
                  options={[
                    { value: SHARED_PLACE, label: '共享区域' },
                    { value: entityId, label: '工作区' },
                  ]}
                  onChange={setPlace}
                />
              </div>
            </div>
            {way.length > 0 && <FolderWay root={placeName} way={way} onOpen={open} />}
          </div>
          <div
            ref={listRef}
            tabIndex={-1}
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain border-y border-[var(--color-hairline)] outline-none"
          >
            {/* Only the workspace's own listing tells it, and it holds for the shared files too. */}
            {own.data?.access === 'off' ? (
              <div className="p-4">
                <InlineBanner
                  tone="warning"
                  title="角色没有打开工作区，共享区域的文件也用不了"
                  detail="在角色设定的「能力」里打开。"
                />
              </div>
            ) : error ? (
              <div className="p-4">
                <InlineBanner
                  tone="destructive"
                  title="打不开这个文件夹"
                  detail={error.message}
                  action={<Button onClick={() => void refetch()}>重试</Button>}
                />
              </div>
            ) : data === undefined || own.isPending ? (
              <div className="p-4">
                <SkeletonRows rows={4} />
              </div>
            ) : data.entries.length === 0 ? (
              <EmptyState
                title={data.folder.length === 0 ? `${placeName}里还没有文件` : '空文件夹'}
              />
            ) : (
              <ul className="py-1.5">
                {sorted(data.entries, { key: 'name', descending: false }).map((entry) => (
                  <li key={entry.name}>{row(entry)}</li>
                ))}
                {data.more > 0 && (
                  <li className="px-4 py-2 text-[12px] text-[var(--color-graphite)]">
                    还有 {data.more} 项没有列出
                  </li>
                )}
              </ul>
            )}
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
