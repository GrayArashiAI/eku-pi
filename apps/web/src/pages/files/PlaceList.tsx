import { FolderUsers } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Avatar, AvatarFrame, type AvatarSize, chatAvatar } from '../../components/Avatar.js';
import { Tag } from '../../components/ui/status.js';
import { goalOf } from './drag.js';
import { type Place, SHARED } from './places.js';

/** The picture of a place, before its name. */
export function PlaceFace({ place, size }: { place: Place; size: AvatarSize }) {
  if (place.chat !== null)
    return <Avatar src={chatAvatar(place.chat)} name={place.name} size={size} />;
  return (
    <AvatarFrame size={size}>
      <FolderUsers className="w-1/2 h-1/2" strokeWidth={1.75} />
    </AvatarFrame>
  );
}

function PlaceRow({
  place,
  selected,
  line,
  onOpen,
}: {
  place: Place;
  selected: boolean;
  /** The second one. */
  line: ReactNode;
  onOpen: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        {...goalOf({ place: place.id, way: [] })}
        aria-current={selected ? 'true' : undefined}
        onClick={onOpen}
        className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--radius-control)] text-left transition-colors duration-100 cursor-pointer ${
          selected
            ? // On a phone the places and the files are never seen together.
              'md:bg-[var(--color-veil-hover)]'
            : 'hover:bg-[var(--color-veil)]'
        }`}
      >
        <PlaceFace place={place} size={32} />
        <span className="flex-1 min-w-0">
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 truncate font-medium">{place.name}</span>
            {place.chat?.enabled === false && <Tag>已停用</Tag>}
          </span>
          <span className="block truncate text-[12px] leading-5 text-[var(--color-graphite)]">
            {line}
          </span>
        </span>
      </button>
    </li>
  );
}

/** The shared area, and under it the chats with their workspaces. */
export function PlaceList({
  chats,
  selected,
  botOf,
  onOpen,
  children,
}: {
  chats: readonly Place[];
  selected: string;
  /** The name of the bot in a chat, which tells two chats of the same group apart. */
  botOf: (place: Place) => string | undefined;
  onOpen: (place: Place) => void;
  /** What stands for the chats while there are none to list. */
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-2">
      <ul>
        <PlaceRow
          place={SHARED}
          selected={selected === SHARED.id}
          line="所有对话都能读"
          onOpen={() => onOpen(SHARED)}
        />
      </ul>
      <h2
        id={headingId}
        className="px-2.5 pt-4 pb-1 text-[12px] leading-[18px] text-[var(--color-faint)]"
      >
        各个对话的工作区
      </h2>
      {children}
      <ul aria-labelledby={headingId} className="space-y-px">
        {chats.map((place) => (
          <PlaceRow
            key={place.id}
            place={place}
            selected={selected === place.id}
            line={[place.chat?.chatType === 'dm' ? '私聊' : '群聊', botOf(place)]
              .filter((part) => part !== undefined)
              .join(' · ')}
            onOpen={() => onOpen(place)}
          />
        ))}
      </ul>
    </div>
  );
}
