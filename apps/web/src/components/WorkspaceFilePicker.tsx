import type { WorkspaceEntry } from '@eku-pi/shared';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type WorkspaceFile, workspaceFileUrl } from '../api/workspace.js';
import { Button } from './ui/button.js';
import { Modal } from './ui/dialog.js';
import { EmptyState, InlineBanner, SkeletonRows } from './ui/status.js';
import { CheckMark } from './ui/toggle.js';
import {
  FileFace,
  FolderWay,
  factsOf,
  iconOf,
  isPicture,
  useWorkspaceFolder,
} from './workspace-files.js';

const ROW =
  'relative flex items-center gap-2.5 w-full px-4 py-1.5 text-left text-[13px] leading-5 -outline-offset-2 cursor-pointer transition-colors hover:bg-[var(--color-veil)]';

function RowContent({ entry, src }: { entry: WorkspaceEntry; src: string | null }) {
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

/** A window to pick files out of a chat's workspace, from one folder or several. */
export function WorkspaceFilePicker({
  entityId,
  onChosen,
  onClose,
}: {
  entityId: string;
  onChosen: (files: WorkspaceFile[]) => void;
  onClose: () => void;
}) {
  const [way, setWay] = useState<readonly string[]>([]);
  const [chosen, setChosen] = useState<readonly WorkspaceFile[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const { data, error, refetch } = useWorkspaceFolder(entityId, way);
  // While a folder loads, the entries of the one before stay on show, and are still in that one.
  const shown = data?.folder.join('/');
  // Another folder starts at its top, and the row that was clicked for it is gone.
  useEffect(() => {
    listRef.current?.focus();
    listRef.current?.scrollTo(0, 0);
  }, [shown]);

  const toggle = (file: WorkspaceFile) => {
    const others = chosen.filter((f) => f.path !== file.path);
    setChosen(others.length < chosen.length ? others : [...chosen, file]);
  };
  const row = (entry: WorkspaceEntry): ReactNode => {
    const path = [...(data?.folder ?? []), entry.name].join('/');
    if (entry.isDirectory) {
      return (
        <button type="button" className={ROW} onClick={() => setWay(path.split('/'))}>
          <RowContent entry={entry} src={null} />
          <ChevronRight
            className="shrink-0 w-4 h-4 text-[var(--color-faint)]"
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </button>
      );
    }
    const checked = chosen.some((f) => f.path === path);
    return (
      <label
        className={`${ROW} has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--color-ring)]`}
      >
        <input
          type="checkbox"
          className="sr-only"
          checked={checked}
          onChange={() => toggle({ path, byteLength: entry.byteLength })}
        />
        <RowContent
          entry={entry}
          src={isPicture(entry.name) ? workspaceFileUrl(entityId, path) : null}
        />
        <CheckMark checked={checked} />
      </label>
    );
  };

  return (
    <Modal
      label="从工作区选择"
      onClose={onClose}
      className="flex-col w-full max-w-[480px] h-full max-h-[560px]"
    >
      {(close) => (
        <>
          <div className="shrink-0 px-4 pt-4 pb-2.5 space-y-1.5">
            <h2 className="text-[15px] leading-5 font-medium">从工作区选择</h2>
            <FolderWay way={way} onOpen={setWay} />
          </div>
          <div
            ref={listRef}
            tabIndex={-1}
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain border-y border-[var(--color-hairline)] outline-none"
          >
            {error ? (
              <div className="p-4">
                <InlineBanner
                  tone="destructive"
                  title="打不开这个文件夹"
                  detail={error.message}
                  action={<Button onClick={() => void refetch()}>重试</Button>}
                />
              </div>
            ) : data === undefined ? (
              <div className="p-4">
                <SkeletonRows rows={4} />
              </div>
            ) : data.access === 'off' ? (
              <div className="p-4">
                <InlineBanner
                  tone="warning"
                  title="角色没有打开工作区，用不了这里的文件"
                  detail="在角色设定的「能力」里打开。"
                />
              </div>
            ) : data.entries.length === 0 ? (
              <EmptyState title={shown === '' ? '工作区里还没有文件' : '空文件夹'} />
            ) : (
              <ul className="py-1.5">
                {data.entries.map((entry) => (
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
