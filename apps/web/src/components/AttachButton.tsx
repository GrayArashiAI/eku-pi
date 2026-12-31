import { FileUp, FolderOpen, Paperclip } from 'lucide-react';
import { type ComponentProps, useRef, useState } from 'react';
import type { PlacedFile } from '../api/files.js';
import { ExistingFilePicker } from './ExistingFilePicker.js';
import { MenuButton } from './menu.js';

/** The paperclip: files of this computer, or ones the chat's character can read already. */
export function AttachButton({
  entityId,
  onUpload,
  onChosen,
  ...button
}: Pick<
  ComponentProps<typeof MenuButton>,
  'align' | 'variant' | 'className' | 'title' | 'disabled'
> & {
  /** The chat whose workspace is on offer beside the shared files. */
  entityId: string;
  onUpload: (files: File[]) => void;
  onChosen: (files: PlacedFile[]) => void;
}) {
  const uploadRef = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  return (
    <>
      <input
        ref={uploadRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-hidden="true"
        className="hidden"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length > 0) onUpload(files);
        }}
      />
      <MenuButton
        {...button}
        label="添加附件"
        size="icon"
        items={[
          { label: '上传文件', icon: FileUp, onSelect: () => uploadRef.current?.click() },
          { label: '选择已有文件', icon: FolderOpen, onSelect: () => setChoosing(true) },
        ]}
      >
        <Paperclip className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </MenuButton>
      {choosing && (
        <ExistingFilePicker
          entityId={entityId}
          onChosen={onChosen}
          onClose={() => setChoosing(false)}
        />
      )}
    </>
  );
}
