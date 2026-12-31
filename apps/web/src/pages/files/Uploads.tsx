import { Button } from '../../components/ui/button.js';
import { UploadStatus } from '../../components/upload.js';
import { Question } from './dialogs.js';
import { pathOf } from './incoming.js';
import { folderText } from './places.js';
import {
  type NamesTakenAnswer,
  stopUploads,
  type TakenBatch,
  type Uploads,
} from './upload-batch.js';

/** How far the upload has come, at the foot of the list, where it moves nothing. */
export function UploadLine({ state, at, files }: NonNullable<Uploads['running']>) {
  const now = files[at - 1];
  return (
    <div className="shrink-0 px-3 md:px-4 py-2 border-t border-[var(--color-hairline)] empty:hidden">
      {files.length > 1 && (
        <div className="flex items-center justify-between gap-2 min-h-7">
          <p className="min-w-0 truncate text-[12px] leading-[18px] tabular-nums">
            {`第 ${at} 个，共 ${files.length} 个：${now ? pathOf(now) : ''}`}
          </p>
          <Button size="sm" variant="ghost" onClick={stopUploads}>
            全部停止
          </Button>
        </div>
      )}
      {state && <UploadStatus state={state} working="已传完，正在放进文件夹" />}
    </div>
  );
}

/** Asks once what becomes of all files whose names are taken. */
export function NamesTaken({
  batch: { taken, to },
  placeName,
  onAnswer,
  onClose,
}: {
  batch: TakenBatch;
  placeName: string;
  onAnswer: (answer: NamesTakenAnswer) => void;
  /** Nothing of the batch goes up. */
  onClose: () => void;
}) {
  return (
    <Question
      title={
        taken.length === 1
          ? `这里已经有「${taken[0]}」了`
          : `这里已经有 ${taken.length} 个同名的文件`
      }
      description={`位置：${folderText(placeName, to.way)}。替换后，原来的文件找不回来。`}
      onClose={onClose}
    >
      {() => (
        <>
          <Button size="sm" onClick={() => onAnswer('skip')}>
            跳过
          </Button>
          <Button size="sm" onClick={() => onAnswer('number')}>
            保留两个
          </Button>
          <Button size="sm" variant="destructive" onClick={() => onAnswer('replace')}>
            替换
          </Button>
        </>
      )}
    </Question>
  );
}
