import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Folder, FolderPlus } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { folderOf, makeFolder, nameOf, transferFiles } from '../../api/files.js';
import { FILES_KEY, FolderWay, useFolder } from '../../components/files.js';
import { Button } from '../../components/ui/button.js';
import { Modal } from '../../components/ui/dialog.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { NameDialog } from './dialogs.js';
import { PlaceFace } from './PlaceList.js';
import { type FileItem, isWithin, itemsIn, type Place, type Where } from './places.js';

const ROW =
  'flex items-center gap-2.5 w-full px-4 py-1.5 pointer-coarse:py-2.5 text-left -outline-offset-2 transition-colors hover:bg-[var(--color-veil)] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:bg-transparent';

function Row({
  face,
  name,
  disabled,
  onOpen,
}: {
  face: ReactNode;
  name: string;
  disabled?: boolean;
  onOpen: () => void;
}) {
  return (
    <li>
      <button type="button" className={ROW} disabled={disabled} onClick={onOpen}>
        {face}
        <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{name}</span>
        <ChevronRight
          className="shrink-0 w-4 h-4 text-[var(--color-faint)]"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>
    </li>
  );
}

/** The folders in the open one. */
function Folders({
  to,
  isBlocked,
  onOpen,
}: {
  to: Where;
  isBlocked: (folder: string) => boolean;
  onOpen: (way: readonly string[]) => void;
}) {
  const { data, error, refetch } = useFolder(to.place, to.way);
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
  // The folders of another place are not shown under this one's name.
  if (data?.place !== to.place) {
    return (
      <div className="p-4">
        <SkeletonRows rows={4} />
      </div>
    );
  }
  const folders = itemsIn(data.folder, data.entries).filter((item) => item.isDirectory);
  if (folders.length === 0) return <EmptyState title="这里没有别的文件夹" />;
  return (
    <ul className="py-1.5">
      {folders.map((folder) => (
        <Row
          key={folder.path}
          name={folder.name}
          disabled={isBlocked(folder.path)}
          onOpen={() => onOpen(folder.path.split('/'))}
          face={
            <Folder
              className="shrink-0 w-4 h-4 text-[var(--color-graphite)]"
              strokeWidth={1.5}
              aria-hidden="true"
            />
          }
        />
      ))}
    </ul>
  );
}

export interface Transferred {
  action: 'move' | 'copy';
  to: Where;
  count: number;
  /** The new names of those that met another file with theirs. */
  renamed: string[];
  /** Links and the like that stayed behind. */
  skipped: number;
}

/** A window to pick where files go: the place first, then the folder in it. */
export function TransferDialog({
  action,
  items,
  from,
  places,
  onDone,
  onClose,
}: {
  action: 'move' | 'copy';
  items: readonly FileItem[];
  /** The place they are in. */
  from: Place;
  places: readonly Place[];
  onDone: (result: Transferred) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const folders = new Set(items.map((item) => folderOf(item.path)));
  /** null while the place is picked. It starts at the folder the files are in. */
  const [to, setTo] = useState<Where | null>(() => {
    const [folder = ''] = folders;
    return { place: from.id, way: folder === '' ? [] : folder.split('/') };
  });
  const [naming, setNaming] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const shown = to && [to.place, ...to.way].join('/');
  // Another folder starts at its top, and the row that was clicked for it is gone.
  useEffect(() => {
    listRef.current?.focus();
    listRef.current?.scrollTo(0, 0);
  }, [shown]);

  const transferMut = useMutation({
    mutationFn: (goal: Where) =>
      transferFiles(from.id, {
        action,
        paths: items.map((item) => item.path),
        to: { place: goal.place, folder: goal.way.join('/') },
      }),
    onSuccess: ({ paths, skipped }, goal) =>
      onDone({
        action,
        to: goal,
        count: items.length,
        renamed: paths.map(nameOf).filter((name, i) => name !== items[i]?.name),
        skipped,
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: [FILES_KEY] }),
  });

  const verb = action === 'move' ? '移动' : '复制';
  const title = items.length === 1 ? `${verb}「${items[0]?.name}」` : `${verb} ${items.length} 项`;
  const place = places.find((p) => p.id === to?.place);
  const isHere =
    to?.place === from.id && folders.size === 1 && folders.has(to?.way.join('/') ?? '');
  const isBlocked = (folder: string) =>
    to?.place === from.id && items.some((item) => item.isDirectory && isWithin(folder, item));

  return (
    <>
      <Modal
        label={title}
        onClose={onClose}
        className="flex-col w-full max-w-[480px] h-full max-h-[560px]"
      >
        {(close) => (
          <>
            <div className="shrink-0 px-4 pt-4 pb-2.5 space-y-1.5">
              <h2 className="text-[15px] leading-5 font-medium line-clamp-2 [overflow-wrap:anywhere]">
                {title}
              </h2>
              <FolderWay
                root="全部位置"
                way={to === null ? [] : [place?.name ?? '', ...to.way]}
                onOpen={([name, ...way]) =>
                  setTo(name === undefined || to === null ? null : { place: to.place, way })
                }
              />
            </div>
            <div
              ref={listRef}
              tabIndex={-1}
              className="flex-1 min-h-0 overflow-y-auto overscroll-contain border-y border-[var(--color-hairline)] outline-none"
            >
              {to === null ? (
                <ul className="py-1.5">
                  {places.map((p) => (
                    <Row
                      key={p.id}
                      name={p.name}
                      face={<PlaceFace place={p} size={28} />}
                      onOpen={() => setTo({ place: p.id, way: [] })}
                    />
                  ))}
                </ul>
              ) : (
                <Folders
                  to={to}
                  isBlocked={isBlocked}
                  onOpen={(way) => setTo({ place: to.place, way })}
                />
              )}
            </div>
            {transferMut.error && (
              <div className="shrink-0 px-4 pt-3">
                <InlineBanner
                  tone="destructive"
                  title={`没有${verb}成功`}
                  detail={transferMut.error.message}
                />
              </div>
            )}
            <div className="shrink-0 flex flex-wrap items-center gap-2 px-4 py-3">
              <Button
                variant="ghost"
                className="-ml-2.5 mr-auto"
                disabled={to === null || transferMut.isPending}
                onClick={() => setNaming(true)}
              >
                <FolderPlus className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
                新建文件夹
              </Button>
              <Button onClick={close}>取消</Button>
              <Button
                variant="primary"
                disabled={to === null || transferMut.isPending || (action === 'move' && isHere)}
                onClick={() => {
                  if (to !== null) transferMut.mutate(to, { onSuccess: close });
                }}
              >
                {transferMut.isPending ? `正在${verb}…` : `${verb}到这里`}
              </Button>
            </div>
          </>
        )}
      </Modal>
      {naming && to !== null && (
        <NameDialog
          title="新建文件夹"
          initial="新文件夹"
          action="新建"
          onSubmit={async (name) => {
            const way = [...to.way, name];
            await makeFolder(to.place, way.join('/'));
            await qc.invalidateQueries({ queryKey: [FILES_KEY, to.place] });
            setTo({ place: to.place, way });
          }}
          onClose={() => setNaming(false)}
        />
      )}
    </>
  );
}
