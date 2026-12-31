import {
  INLINE_UPLOAD_MAX_BYTES,
  type WorkspaceEntry,
  type WorkspaceFileAdded,
} from '@eku-pi/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  File as FileIcon,
  Folder,
  Image as ImageIcon,
  type LucideIcon,
  Upload,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { ApiError, downloadFile } from '../../api/client.js';
import type { EntityRow } from '../../api/responses.js';
import {
  listWorkspace,
  removeFromWorkspace,
  toWorkspace,
  workspaceFileUrl,
} from '../../api/workspace.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { RowMenu } from '../../components/RowMenu.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { UploadStatus, useUpload } from '../../components/upload.js';
import { useFileDrop } from '../../components/use-file-drop.js';
import { formatBytes, formatShortDateTime } from '../format.js';

const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
const STILL_PICTURE = /\.(png|jpe?g|webp)$/i;

/** The name the server gives an uploaded file. */
const storedName = (file: File) => file.name.normalize('NFC').trim();

function iconOf(entry: WorkspaceEntry): LucideIcon {
  if (entry.isDirectory) return Folder;
  return PICTURE.test(entry.name) ? ImageIcon : FileIcon;
}

function factsOf({ byteLength, modifiedAt }: WorkspaceEntry): string {
  return [
    ...(byteLength === null ? [] : [formatBytes(byteLength)]),
    ...(modifiedAt === null ? [] : [formatShortDateTime(modifiedAt)]),
  ].join(' · ');
}

/** The files of a chat's workspace: what is there, and adding and deleting it. */
export function WorkspacePanel({ entity }: { entity: EntityRow }) {
  const qc = useQueryClient();
  const pickerRef = useRef<HTMLInputElement>(null);
  /** The folder that was opened, by the names on the way to it. */
  const [way, setWay] = useState<readonly string[]>([]);
  /** What waits for a yes, with the folder it was put into: another one may be open by now. */
  const [replacing, setReplacing] = useState<{
    files: File[];
    folder: readonly string[];
    taken: string[];
  } | null>(null);
  const [deleting, setDeleting] = useState<{ entry: WorkspaceEntry; path: string } | null>(null);
  const { uploading, upload } = useUpload();

  const folderQ = useQuery({
    queryKey: ['workspace', entity.id, way],
    queryFn: async () => ({ folder: way, ...(await listWorkspace(entity.id, way.join('/'))) }),
    placeholderData: keepPreviousData,
  });
  // While a folder loads, the entries of the one before stay on show, and are still in that one.
  const shown = folderQ.data?.folder ?? way;
  const pathOf = (name: string) => [...shown, name].join('/');
  const refresh = () => qc.invalidateQueries({ queryKey: ['workspace', entity.id] });

  const uploadMut = useMutation({
    mutationFn: async ({
      files,
      folder,
      replace,
    }: {
      files: File[];
      folder: readonly string[];
      replace: readonly string[];
    }) => {
      const large: string[] = [];
      const taken: File[] = [];
      for (const file of files) {
        const name = storedName(file);
        const isAgreed = replace.includes(name);
        let added: WorkspaceFileAdded | null;
        try {
          added = await upload<WorkspaceFileAdded>(
            toWorkspace(entity.id, file, {
              folder: folder.join('/'),
              existing: isAgreed ? 'replace' : 'refuse',
            }),
          );
        } catch (err) {
          // The name is taken, by a file the list leaves out or one that came since.
          if (isAgreed || !(err instanceof ApiError) || err.status !== 409) throw err;
          taken.push(file);
          continue;
        }
        if (added === null) break;
        await refresh();
        if (STILL_PICTURE.test(name) && file.size > INLINE_UPLOAD_MAX_BYTES) large.push(name);
      }
      return { large, taken };
    },
    onMutate: () => {
      downloadMut.reset();
      removeMut.reset();
    },
    onSuccess: ({ taken }, { folder }) => {
      if (taken.length > 0) setReplacing({ files: taken, folder, taken: taken.map(storedName) });
    },
  });
  const removeMut = useMutation({
    mutationFn: (path: string) => removeFromWorkspace(entity.id, path),
    onMutate: () => {
      uploadMut.reset();
      downloadMut.reset();
    },
    onSettled: () => {
      setDeleting(null);
      return refresh();
    },
  });
  const downloadMut = useMutation({
    mutationFn: (name: string) => downloadFile(workspaceFileUrl(entity.id, pathOf(name)), name),
  });

  const add = (files: File[]) => {
    const names = new Set(
      folderQ.data?.entries.filter((e) => !e.isDirectory).map((e) => e.name) ?? [],
    );
    const taken = files.map(storedName).filter((name) => names.has(name));
    if (taken.length > 0) setReplacing({ files, folder: way, taken });
    else uploadMut.mutate({ files, folder: way, replace: [] });
  };
  const canAdd = !uploadMut.isPending && folderQ.isSuccess && !folderQ.isPlaceholderData;
  const drop = useFileDrop(canAdd ? add : null);

  const { entries, more, access } = folderQ.data ?? { entries: [], more: 0, access: null };
  const failure = uploadMut.error ?? removeMut.error ?? downloadMut.error;
  const large = uploadMut.data?.large ?? [];

  return (
    <div {...drop.dropProps} className="min-h-full">
      <DetailFrame
        status={<span className="text-[var(--color-graphite)]">工作区文件</span>}
        title={entity.targetLabel}
        description="在后台消息或定时唤醒的提示里写上文件名，角色就能把文件发到聊天里。"
        action={
          <Button variant="primary" disabled={!canAdd} onClick={() => pickerRef.current?.click()}>
            <Upload className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
            上传
          </Button>
        }
      >
        <input
          ref={pickerRef}
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          className="hidden"
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length > 0) add(files);
          }}
        />
        <div className="space-y-3">
          {access === 'off' && (
            <InlineBanner
              tone="warning"
              title="角色没有打开工作区，用不了这里的文件"
              detail="在角色设定的「能力」里打开。"
            />
          )}
          {failure && <InlineBanner tone="destructive" title={failure.message} />}
          {large.length > 0 && (
            <InlineBanner
              tone="warning"
              title={`${large.join('、')} 超过 ${formatBytes(INLINE_UPLOAD_MAX_BYTES)}，只能当文件发，不能当图片发`}
            />
          )}
          {uploading && <UploadStatus state={uploading} working="已传完，正在放进工作区" />}
          {way.length > 0 && (
            <nav aria-label="所在文件夹" className="flex flex-wrap items-center -ml-2">
              {['工作区', ...way].map((name, i) => (
                <span key={`${i}-${name}`} className="inline-flex items-center min-w-0">
                  {i > 0 && (
                    <ChevronRight
                      className="shrink-0 w-3.5 h-3.5 text-[var(--color-faint)]"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-current={i === way.length ? 'page' : undefined}
                    className={i === way.length ? '!text-[var(--color-ink)]' : ''}
                    onClick={() => setWay(way.slice(0, i))}
                  >
                    {name}
                  </Button>
                </span>
              ))}
            </nav>
          )}
          {folderQ.isError ? (
            <InlineBanner
              tone="destructive"
              title="打不开这个文件夹"
              detail={folderQ.error.message}
              action={<Button onClick={() => void folderQ.refetch()}>重试</Button>}
            />
          ) : folderQ.isLoading ? (
            <SkeletonRows rows={3} />
          ) : (
            <div
              className={`rounded-[var(--radius-panel)] bg-[var(--color-paper)] shadow-raised overflow-hidden ${
                drop.over ? 'outline-2 outline-offset-1 outline-[var(--color-ring)]' : ''
              }`}
            >
              {entries.length === 0 ? (
                <EmptyState
                  title={drop.over ? '松开后上传' : way.length > 0 ? '空文件夹' : '还没有文件'}
                  description="把文件拖到这里，或者点右上角的「上传」。"
                />
              ) : (
                <ul className="divide-y divide-[var(--color-hairline)]">
                  {entries.map((entry) => (
                    <FileRow
                      key={entry.name}
                      entry={entry}
                      url={workspaceFileUrl(entity.id, pathOf(entry.name))}
                      onOpenFolder={() => setWay([...shown, entry.name])}
                      onDownload={() => downloadMut.mutate(entry.name)}
                      onDelete={() => setDeleting({ entry, path: pathOf(entry.name) })}
                    />
                  ))}
                  {more > 0 && (
                    <li className="px-3 py-2 text-[12px] text-[var(--color-graphite)]">
                      还有 {more} 项没有列出
                    </li>
                  )}
                </ul>
              )}
            </div>
          )}
        </div>
      </DetailFrame>
      <ConfirmDialog
        open={replacing !== null}
        title={
          replacing?.taken.length === 1
            ? `替换已有的「${replacing.taken[0]}」？`
            : `替换 ${replacing?.taken.length ?? 0} 个同名文件？`
        }
        description={`位置：${['工作区', ...(replacing?.folder ?? [])].join(' / ')}。原来的文件找不回来。`}
        confirmLabel="替换"
        onClose={() => setReplacing(null)}
        onConfirm={() => {
          if (replacing) {
            const { files, folder, taken } = replacing;
            uploadMut.mutate({ files, folder, replace: taken });
          }
          setReplacing(null);
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        title={`删除「${deleting?.entry.name ?? ''}」？`}
        description={
          deleting?.entry.isDirectory ? '里面的文件会一起删除，找不回来。' : '删除后找不回来。'
        }
        confirmLabel="删除"
        busy={removeMut.isPending}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) removeMut.mutate(deleting.path);
        }}
      />
    </div>
  );
}

function FileRow({
  entry,
  url,
  onOpenFolder,
  onDownload,
  onDelete,
}: {
  entry: WorkspaceEntry;
  url: string;
  onOpenFolder: () => void;
  onDownload: () => void;
  onDelete: () => void;
}) {
  const Icon = iconOf(entry);
  const facts = factsOf(entry);
  const content = (
    <>
      <span className="shrink-0 grid place-items-center size-7 rounded-[var(--radius-control)] bg-[var(--color-inset)] text-[var(--color-graphite)]">
        <Icon className="w-4 h-4" strokeWidth={1.5} aria-hidden="true" />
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
  const look =
    'flex flex-1 min-w-0 items-center gap-2.5 pl-3 py-2 text-left text-[13px] leading-5 -outline-offset-2 cursor-pointer';
  return (
    <li className="flex items-center gap-1 pr-2 transition-colors hover:bg-[var(--color-veil)]">
      {!entry.isDirectory && PICTURE.test(entry.name) ? (
        <a href={url} target="_blank" rel="noreferrer" title="查看" className={look}>
          {content}
        </a>
      ) : (
        <button
          type="button"
          title={entry.isDirectory ? '打开' : '下载'}
          className={look}
          onClick={entry.isDirectory ? onOpenFolder : onDownload}
        >
          {content}
        </button>
      )}
      <RowMenu
        label={`「${entry.name}」`}
        items={[
          !entry.isDirectory && { label: '下载', onSelect: onDownload },
          { label: '删除…', onSelect: onDelete },
        ]}
      />
    </li>
  );
}
