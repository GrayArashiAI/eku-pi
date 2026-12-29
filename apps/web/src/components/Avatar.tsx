import { SELF_UID } from '@eku-pi/shared';
import { createContext, type ReactNode, useContext, useState } from 'react';
import type { AccountRow, EntityRow } from '../api/responses.js';

export const userAvatar = (userId: string) => `/api/users/${userId}/avatar`;
export const accountAvatar = (accountId: string) => `/api/accounts/${accountId}/avatar`;

/** The other person of a private chat. QQ shows a bot no picture of a group. */
export function chatAvatar({ targetUserId }: Pick<EntityRow, 'targetUserId'>): string | null {
  return targetUserId && userAvatar(targetUserId);
}

/** 16px in a line of text, 20px in a table, 24px beside a message, 28px where people are listed, 32px beside two lines. */
export type AvatarSize = 16 | 20 | 24 | 28 | 32;

/** A round place beside a name. Always hidden from screen readers, which read the name. */
export function AvatarFrame({ size, children }: { size: AvatarSize; children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.45 + 2) }}
      className="relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--color-avatar)] font-medium leading-none text-[var(--color-graphite)] select-none"
    >
      {children}
    </span>
  );
}

/** Whether an address gave a picture last time, so that drawing it anew elsewhere does not blink. */
const gave = new Map<string, boolean>();

/** The picture of a person or a bot, or the first letter of the name where there is none. */
export function Avatar({
  src,
  name,
  size = 20,
}: {
  src: string | null;
  name: string;
  size?: AvatarSize;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const picture = src === failed ? null : src;
  const known = picture === null ? false : gave.get(picture);
  return (
    <AvatarFrame size={size}>
      {known === false && Array.from(name.trim())[0]?.toUpperCase()}
      {picture !== null && (
        <>
          <img
            loading={known ? 'eager' : 'lazy'}
            decoding={known ? 'sync' : 'async'}
            src={picture}
            alt=""
            onLoad={() => gave.set(picture, true)}
            onError={() => {
              gave.set(picture, false);
              setFailed(picture);
            }}
            className="absolute inset-0 w-full h-full object-cover"
          />
          {/* A white picture keeps its edge on the white surface. */}
          <span className="absolute inset-0 rounded-full shadow-[inset_0_0_0_0.5px_var(--color-hairline)]" />
        </>
      )}
    </AvatarFrame>
  );
}

/** The chat that the short ids below it belong to, and the bot account in it. */
export interface ChatPeople {
  groupId: string;
  account: Pick<AccountRow, 'id' | 'name'> | undefined;
}

export const ChatPeopleContext = createContext<ChatPeople | null>(null);

export function MemberAvatar({
  uid,
  name,
  size,
}: {
  /** As the chat shows it, such as `u3`. */
  uid: string;
  name: string;
  size?: AvatarSize;
}) {
  const chat = useContext(ChatPeopleContext);
  const isMember = chat !== null && uid !== '' && uid !== SELF_UID;
  return (
    <Avatar
      src={isMember ? `/api/groups/${chat.groupId}/members/${uid}/avatar` : null}
      name={name}
      size={size}
    />
  );
}

/** Her own avatar, that of the chat's bot account. */
export function SelfAvatar({ size }: { size?: AvatarSize }) {
  const account = useContext(ChatPeopleContext)?.account;
  return (
    <Avatar
      src={account ? accountAvatar(account.id) : null}
      name={account?.name ?? ''}
      size={size}
    />
  );
}
