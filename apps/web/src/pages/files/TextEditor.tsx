import { useMutation } from '@tanstack/react-query';
import { type RefObject, useEffect, useEffectEvent, useState } from 'react';
import { ApiError } from '../../api/client.js';
import { fileUrl, folderOf, listFolder, nameOf, saveText } from '../../api/files.js';
import { Button } from '../../components/ui/button.js';
import { InlineBanner } from '../../components/ui/status.js';
import { encodeText, readText, type TextContent } from './texts.js';

/** A text as it was read, with the time of its last change then. */
export interface TextVersion {
  content: TextContent;
  modifiedAt: number | null;
}

async function readChangeTime(place: string, path: string): Promise<number | null> {
  const { entries } = await listFolder(place, folderOf(path));
  const entry = entries.find(({ name }) => name === nameOf(path));
  if (!entry) throw new Error('找不到这个文件，可能已经删除或者改名了');
  return entry.modifiedAt;
}

/** What is in the file at the moment. */
async function readVersion(place: string, path: string): Promise<TextVersion> {
  // The time first: when the file changes in between, the next save is refused, not the change lost.
  const modifiedAt = await readChangeTime(place, path);
  const { content, more } = await readText(fileUrl(place, path));
  if (content === null || more) throw new Error('这个文件现在不能在这里编辑');
  return { content, modifiedAt };
}

/** The text of a file in a field, and under it what saves it. */
export function TextEditor({
  place,
  path,
  start,
  fieldRef,
  onUnsaved,
  onSaved,
  onLeave,
}: {
  place: string;
  path: string;
  start: TextVersion;
  fieldRef: RefObject<HTMLTextAreaElement | null>;
  /** Whether something is typed that is not in the file. */
  onUnsaved: (unsaved: boolean) => void;
  onSaved: (saved: { byteLength: number; modifiedAt: number | null }) => Promise<unknown>;
  onLeave: () => void;
}) {
  const [base, setBase] = useState(start);
  const [text, setText] = useState(start.content.text);
  const [isSaved, setIsSaved] = useState(false);
  const unsaved = text !== base.content.text;

  const reloadMut = useMutation({
    mutationFn: () => readVersion(place, path),
    onSuccess: (version) => {
      saveMut.reset();
      setBase(version);
      setText(version.content.text);
    },
  });
  const saveMut = useMutation({
    mutationFn: async ({ typed, over }: { typed: string; over: boolean }) => {
      const content = { ...base.content, text: typed };
      const saved = await saveText(place, {
        path,
        text: encodeText(content),
        modifiedAt: over ? await readChangeTime(place, path) : base.modifiedAt,
      });
      return { content, saved };
    },
    onMutate: () => reloadMut.reset(),
    onSuccess: ({ content, saved }) => {
      setBase({ content, modifiedAt: saved.modifiedAt });
      setIsSaved(true);
      return onSaved(saved);
    },
  });
  const hasChanged = saveMut.error instanceof ApiError && saveMut.error.status === 409;
  const busy = saveMut.isPending || reloadMut.isPending;
  const save = ({ over = false } = {}) => saveMut.mutate({ typed: text, over });

  useEffect(() => fieldRef.current?.focus(), [fieldRef]);
  const tellUnsaved = useEffectEvent(onUnsaved);
  useEffect(() => tellUnsaved(unsaved), [unsaved]);

  useEffect(() => {
    if (!unsaved) return;
    // Closing or reloading the browser's page asks too.
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [unsaved]);

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key.toLowerCase() !== 's' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    // Even without a change, so that the browser does not save its page.
    e.preventDefault();
    if (unsaved && !busy) save();
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  return (
    <>
      <textarea
        ref={fieldRef}
        aria-label="文件内容"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        value={text}
        readOnly={reloadMut.isPending}
        onChange={(e) => {
          setText(e.target.value);
          setIsSaved(false);
        }}
        className="block flex-1 min-h-0 w-full resize-none px-4 py-3 bg-transparent font-mono text-[16px] sm:text-[12px] leading-6 sm:leading-[18px] [tab-size:4] outline-none"
      />
      {(saveMut.error || reloadMut.error) && (
        <div className="shrink-0 px-4 pb-3">
          {reloadMut.error ? (
            <InlineBanner
              tone="destructive"
              title="没有重新载入"
              detail={reloadMut.error.message}
              action={<Button onClick={() => reloadMut.mutate()}>重试</Button>}
            />
          ) : hasChanged ? (
            <InlineBanner
              tone="warning"
              title="没有保存：这个文件在你打开之后改过了"
              detail="重新载入会丢掉这里没保存的改动，覆盖会丢掉文件里新的内容。"
              action={
                <div className="flex gap-1.5">
                  <Button disabled={busy} onClick={() => reloadMut.mutate()}>
                    重新载入
                  </Button>
                  <Button disabled={busy} onClick={() => save({ over: true })}>
                    覆盖
                  </Button>
                </div>
              }
            />
          ) : (
            <InlineBanner tone="destructive" title="没有保存" detail={saveMut.error?.message} />
          )}
        </div>
      )}
      <footer className="shrink-0 flex items-center justify-end gap-2 px-4 py-2.5 border-t border-[var(--color-hairline)]">
        <Button variant="ghost" onClick={onLeave}>
          退出编辑
        </Button>
        <Button variant="primary" title="Ctrl+S" disabled={!unsaved || busy} onClick={() => save()}>
          {saveMut.isPending ? '保存中…' : isSaved && !unsaved ? '已保存' : '保存'}
        </Button>
      </footer>
    </>
  );
}
