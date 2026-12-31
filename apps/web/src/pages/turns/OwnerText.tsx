import {
  filePlace,
  ownerTextParts,
  type SentFiles,
  type TranscriptAttachment,
} from '@eku-pi/shared';
import { createContext, Fragment, type ReactNode, useContext, useState } from 'react';
import { fileUrl, folderOf, nameOf } from '../../api/files.js';
import { kindOf } from '../../components/file-kinds.js';
import { iconOf } from '../../components/files.js';
import { targetOf, wayOf } from '../files/places.js';
import { MessageBody } from './ChatMessages.js';
import { MediaThumb } from './media.js';
import { isVisual, nounOf } from './OwnMessage.js';

/** The entity whose character the paths below it are written for. */
export const WorkspaceContext = createContext<string | null>(null);

const CHIP =
  'inline-flex items-center gap-1.5 min-w-0 max-w-full h-7 px-2.5 rounded-full bg-[var(--color-paper)] text-[13px] shadow-control';

function ChipText({ name, children }: { name: string; children?: ReactNode }) {
  const Icon = iconOf({ name, isDirectory: false });
  return (
    <>
      <Icon
        className="shrink-0 w-3.5 h-3.5 text-[var(--color-graphite)]"
        strokeWidth={1.75}
        aria-hidden="true"
      />
      <span className="truncate">{name}</span>
      {children}
    </>
  );
}

/** A file as it was sent, out of the media library. */
function KeptFile({ name, kept }: { name: string; kept: TranscriptAttachment }) {
  const { kind, contentId, available, text } = kept;
  if (isVisual(kept) && contentId) {
    return (
      <MediaThumb
        contentId={contentId}
        video={kind === 'video'}
        noun={nounOf(kind)}
        text={text ?? ''}
        small={kind === 'sticker'}
      />
    );
  }
  return available ? (
    <a
      href={`/api/media/${contentId}/file`}
      download={name}
      title={name}
      className={`${CHIP} hover:bg-[#f7f7f7] transition-colors`}
    >
      <ChipText name={name} />
    </a>
  ) : (
    <span className={CHIP}>
      <ChipText name={name}>
        <span className="shrink-0 text-[var(--color-faint)]">文件已清理</span>
      </ChipText>
    </span>
  );
}

/** A file the library has no copy of, as it is now, if it still is. */
function UnkeptFile({ entityId, named }: { entityId: string; named: string }) {
  const [broken, setBroken] = useState(false);
  const { place, path } = filePlace(entityId, named);
  const name = nameOf(path);
  // To the page of the files, which says it well when there is no such file any more.
  const link = {
    href: `#/files/${targetOf({ place, way: wayOf(folderOf(path)) })}`,
    title: named,
  };
  return kindOf(name) === 'picture' && !broken ? (
    <a {...link} className="max-w-full">
      <img
        src={fileUrl(place, path)}
        alt={name}
        loading="lazy"
        className="h-48 w-auto max-w-full object-contain rounded-[var(--radius-control)]"
        onError={() => setBroken(true)}
      />
    </a>
  ) : (
    <a {...link} className={`${CHIP} hover:bg-[#f7f7f7] transition-colors`}>
      <ChipText name={name} />
    </a>
  );
}

/** What the owner wrote to her, with the files that went along. */
export function OwnerText({ text, files }: { text: string; files?: SentFiles }) {
  const entityId = useContext(WorkspaceContext);
  const fileOf = (named: string): ReactNode => {
    const kept = files?.[named];
    if (kept) return <KeptFile name={nameOf(named)} kept={kept} />;
    return entityId === null ? named : <UnkeptFile entityId={entityId} named={named} />;
  };
  return ownerTextParts(text).map((part, i) =>
    part.type === 'text' ? (
      <MessageBody key={`${i}-text`} parts={[part]} large />
    ) : (
      <div key={`${i}-files`} className="flex flex-wrap items-end gap-1.5 py-1">
        {part.paths.map((named, n) => (
          <Fragment key={`${n}-${named}`}>{fileOf(named)}</Fragment>
        ))}
      </div>
    ),
  );
}
