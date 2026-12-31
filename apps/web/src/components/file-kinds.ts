/** What the console can do with a file, told by the end of its name. */
export type FileKind =
  'picture' | 'video' | 'audio' | 'pdf' | 'markdown' | 'table' | 'text' | 'archive' | 'other';

const ENDINGS: Record<Exclude<FileKind, 'other'>, string> = {
  picture: 'png jpg jpeg gif webp avif bmp svg ico',
  video: 'mp4 m4v webm mov',
  audio: 'mp3 m4a aac ogg oga opus wav flac',
  pdf: 'pdf',
  markdown: 'md markdown',
  table: 'csv tsv',
  text: 'txt log json jsonl json5 yaml yml toml ini conf cfg env xml html htm css scss less js mjs cjs jsx ts mts cts tsx vue svelte py rb go rs java kt swift c h cc cpp hpp cs php pl lua r sh bash zsh fish ps1 bat cmd sql graphql proto diff patch srt vtt ass lrc tex rst gitignore dockerfile makefile',
  archive: 'zip tar gz tgz bz2 xz 7z rar zst',
};

const KIND_OF_ENDING = new Map(
  Object.entries(ENDINGS).flatMap(([kind, endings]) =>
    endings.split(' ').map((ending) => [ending, kind as FileKind]),
  ),
);

export function kindOf(name: string): FileKind {
  // `Makefile` and `.gitignore` have no ending but themselves.
  const ending = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return KIND_OF_ENDING.get(ending) ?? 'other';
}

/** A picture the server makes thumbnails of. */
export const hasThumb = (name: string) => /\.(png|jpe?g|gif|webp|avif)$/i.test(name);
/** A picture QQ takes as one, if it is not too large. */
export const isStillPicture = (name: string) => /\.(png|jpe?g|webp)$/i.test(name);
