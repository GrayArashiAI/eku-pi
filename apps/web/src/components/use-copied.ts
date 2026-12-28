import { useState } from 'react';

const COPIED_MS = 1200;

/** Copies a text; `copied` says so for a moment. */
export function useCopied(): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const copy = (text: string) => {
    // Only a page served over HTTPS or from localhost has a clipboard.
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_MS);
    });
  };
  return { copied, copy };
}
