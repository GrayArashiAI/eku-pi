import { INLINE_UPLOAD_MAX_BYTES } from '@eku-pi/shared';
import { ArrowUp, File as FileIcon, Paperclip, Square, X } from 'lucide-react';
import { type ClipboardEvent, type KeyboardEvent, useEffect, useRef } from 'react';
import { Button } from '../../components/ui/button.js';
import { InlineBanner } from '../../components/ui/status.js';
import { useObjectUrl } from '../../components/use-object-url.js';
import { formatBytes } from '../format.js';
import {
  attachFiles,
  type DraftFile,
  detachFile,
  sendDraft,
  stopSending,
  useDraft,
  writeDraft,
} from './draft.js';
import { useRefresh } from './OwnerMessages.js';

function fileState({ file, path, progress, failed }: DraftFile): string {
  if (progress?.phase === 'retrying') return '网络不稳定，正在重试';
  if (progress) return `上传中 ${Math.floor((progress.sent / Math.max(1, progress.total)) * 100)}%`;
  if (failed) return '没有传上去';
  const size = formatBytes(file.size);
  if (path !== null) return `${size} · 已上传`;
  const isStillPicture = file.type.startsWith('image/') && file.type !== 'image/gif';
  return isStillPicture && file.size > INLINE_UPLOAD_MAX_BYTES
    ? `${size} · 太大，只能当文件发`
    : size;
}

function AttachedFile({
  attached,
  onRemove,
}: {
  attached: DraftFile;
  /** null while it cannot be taken away. */
  onRemove: (() => void) | null;
}) {
  const { file, failed } = attached;
  const picture = useObjectUrl(file.type.startsWith('image/') ? file : null);
  return (
    <li className="flex items-center gap-2 min-w-0 max-w-full sm:max-w-[260px] h-11 pl-1 pr-1 rounded-[14px] bg-[var(--color-inset)] animate-arrive">
      <span className="shrink-0 grid place-items-center size-9 overflow-hidden rounded-[10px] bg-[var(--color-paper)]">
        {picture === null ? (
          <FileIcon
            className="w-4 h-4 text-[var(--color-graphite)]"
            strokeWidth={1.5}
            aria-hidden="true"
          />
        ) : (
          <img src={picture} alt="" className="size-full object-cover" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-[18px]" title={file.name}>
          {file.name}
        </span>
        <span
          className={`block truncate text-[12px] leading-4 tabular-nums ${
            failed ? 'text-[var(--color-destructive-fg)]' : 'text-[var(--color-graphite)]'
          }`}
        >
          {fileState(attached)}
        </span>
      </span>
      <Button
        size="icon"
        variant="ghost"
        className="!size-7 !rounded-full"
        aria-label={`移除 ${file.name}`}
        title="移除"
        disabled={onRemove === null}
        onClick={onRemove ?? undefined}
      >
        <X className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
      </Button>
    </li>
  );
}

/** Where the owner writes to her; nothing of it reaches the chat. */
export function Composer({
  entityId,
  botName,
  isDm,
  enabled,
  live,
  onSent,
}: {
  entityId: string;
  botName: string;
  isDm: boolean;
  enabled: boolean;
  /** Whether the connection to the open chat stands. */
  live: boolean;
  onSent: () => void;
}) {
  const { text, files, sending, error } = useDraft(entityId);
  const refresh = useRefresh(live);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  // What was chosen, dropped or pasted waits for a word about it.
  const count = files.length;
  const lastCount = useRef(count);
  useEffect(() => {
    if (count > lastCount.current) textRef.current?.focus();
    lastCount.current = count;
  }, [count]);

  const ready = enabled && !sending && (text.trim() !== '' || count > 0);
  const submit = async () => {
    if (!ready || !(await sendDraft(entityId))) return;
    refresh();
    // Someone who has gone to another chat stays there.
    if (isOpen.current) onSent();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    // A touch keyboard has no other way to start a new line.
    if (matchMedia('(pointer: coarse)').matches) return;
    e.preventDefault();
    void submit();
  };
  const onPaste = (e: ClipboardEvent) => {
    const pasted = [...e.clipboardData.files];
    // A copied table or paragraph brings a picture of itself along with its text.
    if (pasted.length === 0 || e.clipboardData.types.includes('text/plain')) return;
    e.preventDefault();
    attachFiles(entityId, pasted);
  };
  const hint = matchMedia('(pointer: coarse)').matches ? undefined : 'Shift+Enter 换行';
  const canStop = sending && files.some((f) => f.progress !== null);
  const icon = 'w-4 h-4';
  return (
    // The gutter of the transcript's scrollbar, so that both columns line up.
    <div className="relative shrink-0">
      {/* What scrolls out under the field fades instead of being cut. */}
      <div
        aria-hidden="true"
        className="absolute inset-x-0 bottom-full h-6 mr-2 pointer-events-none bg-linear-to-t from-[var(--color-paper)] to-transparent"
      />
      <div className="overflow-hidden [scrollbar-gutter:stable]">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="w-full max-w-[1080px] mx-auto px-5 md:px-8 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] space-y-2"
        >
          {error !== null && <InlineBanner tone="destructive" title="发送失败" detail={error} />}
          {/* The buttons stand 6px from the edge, so a single line ends in half circles around them. */}
          <div
            className={`rounded-[20px] pointer-coarse:rounded-[24px] bg-[var(--color-paper)] shadow-raised transition-shadow has-[textarea:focus-visible]:outline-[1.5px] has-[textarea:focus-visible]:outline-[var(--color-ring)] ${
              enabled ? '' : 'opacity-60'
            }`}
          >
            {count > 0 && (
              <ul aria-label="附件" className="flex flex-wrap gap-1.5 px-1.5 pt-1.5">
                {files.map((attached) => (
                  <AttachedFile
                    key={attached.id}
                    attached={attached}
                    onRemove={sending ? null : () => detachFile(entityId, attached.id)}
                  />
                ))}
              </ul>
            )}
            <div className="flex items-end gap-1 p-1.5">
              <input
                ref={pickerRef}
                type="file"
                multiple
                tabIndex={-1}
                aria-hidden="true"
                className="hidden"
                onChange={(e) => {
                  attachFiles(entityId, [...(e.target.files ?? [])]);
                  e.target.value = '';
                }}
              />
              <Button
                size="icon"
                variant="ghost"
                className="shrink-0 !rounded-full"
                aria-label="添加附件"
                title="添加附件，也可以直接拖进来或粘贴"
                disabled={!enabled || sending}
                onClick={() => pickerRef.current?.click()}
              >
                <Paperclip className={icon} strokeWidth={1.75} aria-hidden="true" />
              </Button>
              <textarea
                ref={textRef}
                rows={1}
                value={text}
                disabled={!enabled}
                readOnly={sending}
                aria-label={`在后台跟${botName}说话，${isDm ? '对方' : '群里'}看不到`}
                placeholder={enabled ? hint : '这个聊天已停用'}
                onChange={(e) => writeDraft(entityId, e.target.value)}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                className="block flex-1 min-w-0 max-h-48 resize-none [field-sizing:content] bg-transparent px-1 py-1 pointer-coarse:py-2 text-[16px] sm:text-[13px] leading-5 text-[var(--color-ink)] placeholder:text-[var(--color-faint)] outline-none"
              />
              {canStop ? (
                // Its own button: one that turned into the other under the click would send again.
                <Button
                  size="icon"
                  variant="primary"
                  className="shrink-0 !rounded-full"
                  key="stop"
                  aria-label="停止上传"
                  title="停止上传"
                  onClick={() => {
                    stopSending(entityId);
                    textRef.current?.focus();
                  }}
                >
                  <Square className="w-3 h-3 fill-current" strokeWidth={1.75} aria-hidden="true" />
                </Button>
              ) : (
                <Button
                  key="send"
                  type="submit"
                  size="icon"
                  variant="primary"
                  className="shrink-0 !rounded-full"
                  aria-label="发送"
                  title="发送"
                  disabled={!ready}
                >
                  <ArrowUp className={icon} strokeWidth={1.75} aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
