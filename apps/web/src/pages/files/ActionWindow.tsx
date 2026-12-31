import { SHARED_PLACE } from '@eku-pi/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { deleteFiles, makeFolder, renameFile, saveText } from '../../api/files.js';
import type { EntityRow } from '../../api/responses.js';
import { FILES_KEY } from '../../components/files.js';
import { Button } from '../../components/ui/button.js';
import { ChatDialog, NameDialog, Question } from './dialogs.js';
import { type FileItem, folderText, type Place, stemLength, type Where } from './places.js';
import { TransferDialog, type Transferred } from './TransferDialog.js';

/** What is asked about before it is done. */
export type Asking =
  | { kind: 'folder' | 'text' }
  | { kind: 'rename' | 'attach'; item: FileItem }
  | { kind: 'move' | 'copy'; items: readonly FileItem[] }
  | {
      kind: 'delete';
      items: readonly FileItem[];
      /** Opens in the place of a file that is open. */
      instead?: FileItem | null;
    };

/** What came of an action, over the list. */
export interface Notice {
  tone: 'success' | 'warning' | 'destructive' | 'info';
  title: string;
  detail?: string;
  /** A folder the notice leads to. */
  to?: Where;
}

const NEW_TEXT = '新文件.txt';

function transferNotice(
  { action, to, count, renamed, skipped }: Transferred,
  places: readonly Place[],
): Notice {
  const goal = folderText(places.find((p) => p.id === to.place)?.name ?? '', to.way);
  if (skipped === 0) {
    const verb = action === 'move' ? '移动' : '复制';
    return {
      tone: 'success',
      title: `已${verb} ${count} 项到「${goal}」`,
      detail:
        renamed.length === 0
          ? undefined
          : `那里有同名的，所以改名为${renamed
              .slice(0, 3)
              .map((name) => `「${name}」`)
              .join('')}${renamed.length > 3 ? ` 等 ${renamed.length} 项` : ''}。`,
      to,
    };
  }
  return {
    tone: 'warning',
    title: `已复制到「${goal}」，但里面有 ${skipped} 个链接之类的东西不能复制`,
    detail: action === 'move' ? '原来的文件夹也还留着。' : undefined,
    to,
  };
}

function DeleteQuestion({
  place,
  items,
  onDeleted,
  onClose,
}: {
  place: Place;
  items: readonly FileItem[];
  onDeleted: () => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const deleteMut = useMutation({
    mutationFn: () =>
      deleteFiles(
        place.id,
        items.map((item) => item.path),
      ),
    // One of several may be gone although another one failed.
    onSettled: () => qc.invalidateQueries({ queryKey: [FILES_KEY] }),
  });
  return (
    <Question
      title={items.length === 1 ? `删除「${items[0]?.name}」？` : `删除 ${items.length} 项？`}
      description={[
        items.some((item) => item.isDirectory) && '文件夹里的文件会一起删除。',
        place.id === SHARED_PLACE && '所有对话都不能再用。',
        '删除后找不回来。',
      ]
        .filter((part) => part !== false)
        .join('')}
      problem={deleteMut.error?.message}
      onClose={onClose}
    >
      {(close) => (
        <>
          <Button size="sm" onClick={close}>
            取消
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={deleteMut.isPending}
            onClick={() =>
              deleteMut.mutate(undefined, {
                onSuccess: () => {
                  close();
                  onDeleted();
                },
              })
            }
          >
            删除
          </Button>
        </>
      )}
    </Question>
  );
}

/** The window of an action that needs an answer, a name or a goal first. */
export function ActionWindow({
  asking,
  place,
  places,
  way,
  onNotice,
  onMade,
  onWrite,
  onDeleted,
  onAttach,
  onClose,
}: {
  asking: Asking;
  place: Place;
  places: readonly Place[];
  /** The open folder, which takes what is new. */
  way: readonly string[];
  onNotice: (notice: Notice) => void;
  /** Something new is in the open folder. */
  onMade: () => void;
  /** Opens a new text file to write into it. */
  onWrite: (item: FileItem) => void;
  onDeleted: (instead: FileItem | null) => void;
  onAttach: (chat: EntityRow, item: FileItem) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: [FILES_KEY] });
  const made = useRef<FileItem>(undefined);

  switch (asking.kind) {
    case 'folder':
      return (
        <NameDialog
          title="新建文件夹"
          initial="新文件夹"
          action="新建"
          onSubmit={async (name) => {
            await makeFolder(place.id, [...way, name].join('/'));
            onMade();
            await refresh();
          }}
          onClose={onClose}
        />
      );
    case 'text':
      return (
        <NameDialog
          title="新建文本文件"
          initial={NEW_TEXT}
          selected={stemLength({ name: NEW_TEXT, isDirectory: false })}
          action="新建"
          onSubmit={async (name) => {
            const path = [...way, name].join('/');
            const saved = await saveText(place.id, { path, text: '', modifiedAt: null });
            made.current = { name, path, isDirectory: false, ...saved };
            onMade();
            await refresh();
          }}
          onClose={() => {
            onClose();
            // Once this window is gone, so that the text field of the next one keeps the focus.
            if (made.current) onWrite(made.current);
          }}
        />
      );
    case 'rename': {
      const { item } = asking;
      return (
        <NameDialog
          title={item.isDirectory ? '重命名文件夹' : '重命名文件'}
          initial={item.name}
          selected={stemLength(item)}
          action="重命名"
          onSubmit={async (name) => {
            if (name === item.name) return;
            await renameFile(place.id, item.path, name);
            await refresh();
          }}
          onClose={onClose}
        />
      );
    }
    case 'delete':
      return (
        <DeleteQuestion
          place={place}
          items={asking.items}
          onDeleted={() => onDeleted(asking.instead ?? null)}
          onClose={onClose}
        />
      );
    case 'attach':
      return (
        <ChatDialog
          chats={places.flatMap(({ chat }) => (chat?.enabled ? [chat] : []))}
          onPick={(chat) => onAttach(chat, asking.item)}
          onClose={onClose}
        />
      );
    default:
      return (
        <TransferDialog
          action={asking.kind}
          items={asking.items}
          from={place}
          places={places}
          onDone={(result) => onNotice(transferNotice(result, places))}
          onClose={onClose}
        />
      );
  }
}
