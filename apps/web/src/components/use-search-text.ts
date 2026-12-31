import { type ChangeEvent, useEffect, useState } from 'react';

const TYPING_PAUSE_MS = 250;

/** `text` follows the field when the typing pauses, and leaves out what an input method is at. */
export function useSearchText() {
  const [draft, setDraft] = useState('');
  const [composing, setComposing] = useState(false);
  const [text, setText] = useState('');
  useEffect(() => {
    if (composing) return;
    const typed = draft.trim();
    // Without anything to look for, the list is back at once.
    const timer = setTimeout(() => setText(typed), typed === '' ? 0 : TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [draft, composing]);
  return {
    text,
    clear: () => {
      setDraft('');
      setText('');
    },
    inputProps: {
      value: draft,
      onChange: (event: ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
      onCompositionStart: () => setComposing(true),
      onCompositionEnd: () => setComposing(false),
    },
  };
}
