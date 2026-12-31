import { Paperclip } from 'lucide-react';
import { type ComponentProps, useRef, useState } from 'react';
import type { WorkspaceFile } from '../api/workspace.js';
import { MenuButton } from './menu.js';
import { WorkspaceFilePicker } from './WorkspaceFilePicker.js';

/** The paperclip: files of this computer, or ones that are in the chat's workspace already. */
export function AttachButton({
  entityId,
  onUpload,
  onChosen,
  ...button
}: Pick<
  ComponentProps<typeof MenuButton>,
  'align' | 'variant' | 'className' | 'title' | 'disabled'
> & {
  /** Whose workspace. */
  entityId: string;
  onUpload: (files: File[]) => void;
  onChosen: (files: WorkspaceFile[]) => void;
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
          { label: '上传文件', onSelect: () => uploadRef.current?.click() },
          { label: '从工作区选择', onSelect: () => setChoosing(true) },
        ]}
      >
        <Paperclip className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </MenuButton>
      {choosing && (
        <WorkspaceFilePicker
          entityId={entityId}
          onChosen={onChosen}
          onClose={() => setChoosing(false)}
        />
      )}
    </>
  );
}
