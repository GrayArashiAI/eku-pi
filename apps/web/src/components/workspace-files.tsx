import type { WorkspaceEntry } from '@eku-pi/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  ChevronRight,
  File as FileIcon,
  Folder,
  Image as ImageIcon,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { listWorkspace } from '../api/workspace.js';
import { formatBytes, formatShortDateTime } from '../pages/format.js';
import { Button } from './ui/button.js';

/** A picture the browser shows by itself. */
export const isPicture = (name: string) => /\.(png|jpe?g|gif|webp)$/i.test(name);
export const isStillPicture = (name: string) => /\.(png|jpe?g|webp)$/i.test(name);

export function iconOf(entry: WorkspaceEntry): LucideIcon {
  if (entry.isDirectory) return Folder;
  return isPicture(entry.name) ? ImageIcon : FileIcon;
}

export function factsOf({ byteLength, modifiedAt }: WorkspaceEntry): string {
  return [
    ...(byteLength === null ? [] : [formatBytes(byteLength)]),
    ...(modifiedAt === null ? [] : [formatShortDateTime(modifiedAt)]),
  ].join(' · ');
}

/** One folder of a chat's workspace, by the names on the way to it. */
export function useWorkspaceFolder(entityId: string, way: readonly string[]) {
  return useQuery({
    queryKey: ['workspace', entityId, way],
    queryFn: async () => ({ folder: way, ...(await listWorkspace(entityId, way.join('/'))) }),
    placeholderData: keepPreviousData,
    // The character works in it too.
    staleTime: 0,
  });
}

/** The folders on the way to the open one, each a step back; nothing at the top. */
export function FolderWay({
  way,
  onOpen,
}: {
  way: readonly string[];
  onOpen: (way: readonly string[]) => void;
}) {
  if (way.length === 0) return null;
  return (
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
            onClick={() => onOpen(way.slice(0, i))}
          >
            {name}
          </Button>
        </span>
      ))}
    </nav>
  );
}

/** What a file looks like in a small square: the picture itself, or an icon. */
export function FileFace({
  src,
  icon: Icon = FileIcon,
}: {
  /** null for a file that is no picture. */
  src: string | null;
  icon?: LucideIcon;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  return src === null || src === broken ? (
    <Icon className="w-4 h-4 text-[var(--color-graphite)]" strokeWidth={1.5} aria-hidden="true" />
  ) : (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className="size-full object-cover"
      onError={() => setBroken(src)}
    />
  );
}
