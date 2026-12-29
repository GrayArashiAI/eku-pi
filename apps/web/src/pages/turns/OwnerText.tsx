import { ownerTextParts } from '@eku-pi/shared';
import { File as FileIcon } from 'lucide-react';
import { createContext, useContext, useState } from 'react';
import { workspaceFileUrl } from '../../api/workspace.js';
import { MessageBody } from './ChatMessages.js';

/** The entity whose workspace holds the files named below it. */
export const WorkspaceContext = createContext<string | null>(null);

const PICTURE = /\.(png|jpe?g|gif|webp)$/i;

/** A picture as itself, any other file by its name, as is a picture that cannot be shown. */
function SentFile({ path }: { path: string }) {
  const entityId = useContext(WorkspaceContext);
  const [broken, setBroken] = useState(false);
  if (entityId === null) return path;
  const url = workspaceFileUrl(entityId, path);
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (PICTURE.test(path) && !broken) {
    return (
      <a href={url} target="_blank" rel="noreferrer" title={path} className="max-w-full">
        <img
          src={url}
          alt={name}
          loading="lazy"
          className="h-36 w-auto max-w-full object-contain rounded-[var(--radius-control)]"
          onError={() => setBroken(true)}
        />
      </a>
    );
  }
  return (
    <a
      href={url}
      title={path}
      className="inline-flex items-center gap-1.5 min-w-0 max-w-full h-7 px-2.5 rounded-full bg-[var(--color-paper)] text-[13px] shadow-control hover:bg-[#f7f7f7] transition-colors"
    >
      <FileIcon
        className="shrink-0 w-3.5 h-3.5 text-[var(--color-graphite)]"
        strokeWidth={1.75}
        aria-hidden="true"
      />
      <span className="truncate">{name}</span>
    </a>
  );
}

/** What the owner wrote to her, with the files that went along. */
export function OwnerText({ text }: { text: string }) {
  return ownerTextParts(text).map((part, i) =>
    part.type === 'text' ? (
      <MessageBody key={`${i}-text`} parts={[part]} large />
    ) : (
      <div key={`${i}-files`} className="flex flex-wrap items-end gap-1.5 py-1">
        {part.paths.map((path, n) => (
          <SentFile key={`${n}-${path}`} path={path} />
        ))}
      </div>
    ),
  );
}
