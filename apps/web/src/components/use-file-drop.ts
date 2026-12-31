import { type DragEvent, useEffect, useState } from 'react';

type Drag = Pick<globalThis.DragEvent, 'dataTransfer'>;

export const hasFiles = (e: Drag) => e.dataTransfer?.types.includes('Files') === true;

/** The dropped files; a folder comes as a file that cannot be read, and is left out. */
function filesOf(transfer: DataTransfer): File[] {
  return [...transfer.items].flatMap((item) => {
    if (item.kind !== 'file' || item.webkitGetAsEntry()?.isDirectory) return [];
    return item.getAsFile() ?? [];
  });
}

/** A file dropped where nothing takes it does nothing, where the browser would leave the page for it. */
export function useStrayDropsIgnored(): void {
  useEffect(() => {
    const ignore = (e: globalThis.DragEvent) => {
      if (e.defaultPrevented || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', ignore);
    window.addEventListener('drop', ignore);
    return () => {
      window.removeEventListener('dragover', ignore);
      window.removeEventListener('drop', ignore);
    };
  }, []);
}

/** Lets files be dropped on the element that gets `dropProps`. null takes none for now. */
export function useFileDrop(onFiles: ((files: File[]) => void) | null) {
  const [over, setOver] = useState(false);
  useStrayDropsIgnored();

  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if (onFiles === null || !hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: DragEvent) => {
      setOver(false);
      if (onFiles === null || !hasFiles(e)) return;
      e.preventDefault();
      const files = filesOf(e.dataTransfer);
      if (files.length > 0) onFiles(files);
    },
  };
  return { over: over && onFiles !== null, dropProps };
}
