import type { FileEntry } from '@eku-pi/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  ChevronRight,
  File as FileIcon,
  FileText,
  Film,
  Folder,
  FolderArchive,
  Image as ImageIcon,
  type LucideIcon,
  Music,
  Table,
} from 'lucide-react';
import { useState } from 'react';
import { listFolder } from '../api/files.js';
import { formatBytes, formatShortDateTime } from '../pages/format.js';
import { type FileKind, kindOf } from './file-kinds.js';
import { Button } from './ui/button.js';

const ICONS: Record<FileKind, LucideIcon> = {
  picture: ImageIcon,
  video: Film,
  audio: Music,
  pdf: FileText,
  markdown: FileText,
  table: Table,
  text: FileText,
  archive: FolderArchive,
  other: FileIcon,
};

export function iconOf({ name, isDirectory }: Pick<FileEntry, 'name' | 'isDirectory'>): LucideIcon {
  return isDirectory ? Folder : ICONS[kindOf(name)];
}

export function factsOf({ byteLength, modifiedAt }: FileEntry): string {
  return [
    ...(byteLength === null ? [] : [formatBytes(byteLength)]),
    ...(modifiedAt === null ? [] : [formatShortDateTime(modifiedAt)]),
  ].join(' · ');
}

/** The files of every place change with an upload or by a character; all lists start with this. */
export const FILES_KEY = 'files';

/** One folder of a place, by the names on the way to it. */
export function useFolder(place: string, way: readonly string[]) {
  return useQuery({
    queryKey: [FILES_KEY, place, 'folder', way],
    queryFn: async () => ({ place, folder: way, ...(await listFolder(place, way.join('/'))) }),
    placeholderData: keepPreviousData,
    // The characters work in them too.
    staleTime: 0,
    refetchInterval: 10_000,
    refetchOnWindowFocus: true,
  });
}

/** The folders on the way to the open one, each a step back. */
export function FolderWay({
  root,
  way,
  onOpen,
  goalOf,
}: {
  /** What the top is called. */
  root: string;
  way: readonly string[];
  onOpen: (way: readonly string[]) => void;
  /** Marks each folder as one that things can be dropped on. */
  goalOf?: (way: readonly string[]) => object;
}) {
  return (
    <nav aria-label="所在文件夹" className="flex flex-wrap items-center -ml-2 min-w-0">
      {[root, ...way].map((name, i) => (
        <span key={`${i}-${name}`} className="inline-flex items-center min-w-0 max-w-full">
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
            className={`min-w-0 ${i === way.length ? '!text-[var(--color-ink)]' : ''}`}
            onClick={() => onOpen(way.slice(0, i))}
            {...goalOf?.(way.slice(0, i))}
          >
            <span className="truncate">{name}</span>
          </Button>
        </span>
      ))}
    </nav>
  );
}

/** What a file looks like in a square: the picture itself, or an icon. */
export function FileFace({
  src,
  icon: Icon = FileIcon,
  large = false,
}: {
  /** null for a file that is no picture. */
  src: string | null;
  icon?: LucideIcon;
  /** The square has room for all of the picture. */
  large?: boolean;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  return src === null || src === broken ? (
    <Icon
      className={`${large ? 'w-8 h-8' : 'w-4 h-4'} text-[var(--color-graphite)]`}
      strokeWidth={large ? 1.25 : 1.5}
      aria-hidden="true"
    />
  ) : (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      // What is dragged is the row or tile around it.
      draggable={false}
      className={`size-full ${large ? 'object-contain' : 'object-cover'}`}
      onError={() => setBroken(src)}
    />
  );
}
