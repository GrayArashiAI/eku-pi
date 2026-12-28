import { useEffect, useRef, useState } from 'react';
import { type UploadProgress, type UploadRequest, uploadFile } from '../api/upload.js';
import { formatBytes } from '../pages/format.js';
import { Button } from './ui/button.js';
import { Meter } from './ui/status.js';

/** What stands under a form while its file goes to the server; null when nothing does. */
export interface UploadState {
  progress: UploadProgress;
  cancel: () => void;
}

/** Uploads for one form. An upload the owner cancels gives null. */
export function useUpload() {
  const [state, setState] = useState<UploadState | null>(null);
  const running = useRef<AbortController | null>(null);
  const upload = async <T,>(
    request: Omit<UploadRequest, 'signal' | 'onProgress'>,
  ): Promise<T | null> => {
    const controller = new AbortController();
    running.current = controller;
    const cancel = () => controller.abort();
    try {
      return await uploadFile<T>({
        ...request,
        signal: controller.signal,
        onProgress: (progress) => setState({ progress, cancel }),
      });
    } catch (err) {
      if (controller.signal.aborted) return null;
      throw err;
    } finally {
      if (running.current === controller) setState(null);
    }
  };
  return { uploading: state, upload };
}

/** A file that is there within this time needs no bar. */
const SHOW_AFTER_MS = 500;

/** How far the upload has come; it can be cancelled until the server works on the file. */
export function UploadStatus({ state, working }: { state: UploadState; working: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SHOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;

  const { phase, sent, total } = state.progress;
  const share = total > 0 ? sent / total : 1;
  // Rounded down: 100% says that all of it is there.
  const percent = `${Math.floor(share * 100)}%`;
  const [doing, howFar] = {
    sending: ['上传中', ` ${percent}，共 ${formatBytes(total)}`],
    retrying: ['网络不稳定，正在重试', ` ${percent}`],
    working: [working, ''],
  }[phase];
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 min-h-7">
        <p className="text-[12px] leading-[18px] tabular-nums text-[var(--color-graphite)]">
          {/* A screen reader hears what changes, without every percent. */}
          <span role="status">{doing}</span>
          {howFar}
        </p>
        {phase !== 'working' && (
          <Button size="sm" variant="ghost" onClick={state.cancel}>
            取消
          </Button>
        )}
      </div>
      <Meter share={share} />
    </div>
  );
}
