import { filePlace, ownerTextParts } from '@eku-pi/shared';
import { createContext, useContext, useState } from 'react';
import { fileUrl, nameOf } from '../../api/files.js';
import { kindOf } from '../../components/file-kinds.js';
import { iconOf } from '../../components/files.js';
import { MessageBody } from './ChatMessages.js';

/** The entity whose character the paths below it are written for. */
export const WorkspaceContext = createContext<string | null>(null);

/** A picture as itself, any other file by its name, as is a picture that cannot be shown. */
function SentFile({ named }: { named: string }) {
  const entityId = useContext(WorkspaceContext);
  const [broken, setBroken] = useState(false);
  if (entityId === null) return named;
  const { place, path } = filePlace(entityId, named);
  const name = nameOf(path);
  if (kindOf(name) === 'picture' && !broken) {
    const url = fileUrl(place, path);
    return (
      <a href={url} target="_blank" rel="noreferrer" title={named} className="max-w-full">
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
  const Icon = iconOf({ name, isDirectory: false });
  return (
    <a
      href={fileUrl(place, path, { download: true })}
      title={named}
      className="inline-flex items-center gap-1.5 min-w-0 max-w-full h-7 px-2.5 rounded-full bg-[var(--color-paper)] text-[13px] shadow-control hover:bg-[#f7f7f7] transition-colors"
    >
      <Icon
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
        {part.paths.map((named, n) => (
          <SentFile key={`${n}-${named}`} named={named} />
        ))}
      </div>
    ),
  );
}
