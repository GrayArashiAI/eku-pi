import { useMutation } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { EntityRow } from '../../api/responses.js';
import { Avatar, chatAvatar } from '../../components/Avatar.js';
import { Button } from '../../components/ui/button.js';
import { Modal } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { EmptyState, InlineBanner } from '../../components/ui/status.js';

const SMALL = 'flex-col w-full max-w-[400px] max-h-full';

/** Buttons at the end of a small window. */
function Answers({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2 pt-1">{children}</div>;
}

/**
 * Asks before something is done. ConfirmDialog cannot stand over a Modal, which covers everything
 * outside itself. Put it beside that Modal and not in it: React passes the closing of the inner one
 * on to the outer one.
 */
export function Question({
  title,
  description,
  problem,
  onClose,
  children,
}: {
  title: string;
  description?: string;
  /** Why the last answer came to nothing. */
  problem?: string;
  onClose: () => void;
  /** The answers, the harmless one first: it has the focus. */
  children: (close: () => void) => ReactNode;
}) {
  const answersRef = useRef<HTMLDivElement>(null);
  useEffect(() => answersRef.current?.querySelector('button')?.focus(), []);
  return (
    <Modal label={title} onClose={onClose} className={SMALL}>
      {(close) => (
        <div className="p-5 space-y-4 overflow-y-auto">
          <div className="space-y-1.5">
            <h2 className="text-[15px] leading-5 font-medium [overflow-wrap:anywhere]">{title}</h2>
            {description && (
              <p className="leading-[19px] text-[var(--color-graphite)] [overflow-wrap:anywhere]">
                {description}
              </p>
            )}
          </div>
          {problem && <InlineBanner tone="destructive" title={problem} />}
          <div ref={answersRef}>
            <Answers>{children(close)}</Answers>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Asks for the name of a file or folder. */
export function NameDialog({
  title,
  initial,
  selected = initial.length,
  action,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  /** How much of the name is selected, from its start. */
  selected?: number;
  action: string;
  /** The window stays open with the reason when it fails. */
  onSubmit: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  const submitMut = useMutation({ mutationFn: onSubmit });
  const first = useRef(selected);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.setSelectionRange(0, first.current);
  }, []);
  const typed = name.trim();
  return (
    <Modal label={title} onClose={onClose} className={SMALL}>
      {(close) => (
        <form
          className="p-5 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed === '' || submitMut.isPending) return;
            submitMut.mutate(typed, { onSuccess: close });
          }}
        >
          <h2 className="text-[15px] leading-5 font-medium">{title}</h2>
          <div className="space-y-2">
            <Input
              ref={inputRef}
              aria-label="名称"
              autoComplete="off"
              spellCheck={false}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                submitMut.reset();
              }}
            />
            {submitMut.error && <InlineBanner tone="destructive" title={submitMut.error.message} />}
          </div>
          <Answers>
            <Button size="sm" onClick={close}>
              取消
            </Button>
            <Button
              size="sm"
              type="submit"
              variant="primary"
              disabled={typed === '' || submitMut.isPending}
            >
              {action}
            </Button>
          </Answers>
        </form>
      )}
    </Modal>
  );
}

/** Picks the chat whose background message a shared file goes into. */
export function ChatDialog({
  chats,
  onPick,
  onClose,
}: {
  chats: readonly EntityRow[];
  onPick: (chat: EntityRow) => void;
  onClose: () => void;
}) {
  const choicesRef = useRef<HTMLDivElement>(null);
  useEffect(() => choicesRef.current?.querySelector('button')?.focus(), []);
  return (
    <Modal
      label="选择对话"
      onClose={onClose}
      className="flex-col w-full max-w-[400px] max-h-[min(100%,560px)]"
    >
      {(close) => (
        <div ref={choicesRef} className="contents">
          <h2 className="shrink-0 px-5 pt-5 pb-2 text-[15px] leading-5 font-medium">
            添加到哪个对话的后台消息？
          </h2>
          {chats.length === 0 ? (
            <EmptyState title="还没有启用的对话" description="在「对话接入」里添加或启用。" />
          ) : (
            <ul className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2.5 py-1 space-y-px">
              {chats.map((chat) => (
                <li key={chat.id}>
                  <button
                    type="button"
                    className="flex items-center gap-2.5 w-full px-2.5 py-1.5 pointer-coarse:py-2.5 rounded-[var(--radius-control)] text-left -outline-offset-2 hover:bg-[var(--color-veil)] transition-colors cursor-pointer"
                    onClick={() => {
                      close();
                      onPick(chat);
                    }}
                  >
                    <Avatar src={chatAvatar(chat)} name={chat.targetLabel} size={28} />
                    <span className="min-w-0 truncate font-medium">{chat.targetLabel}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="shrink-0 flex justify-end px-5 pt-2 pb-4">
            <Button size="sm" onClick={close}>
              取消
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
