import { createContext, useContext, useEffect } from 'react';

export interface DetailSheet {
  /** Where the sheet's bar shows the state of what is open; null until it is drawn. */
  statusSlot: HTMLElement | null;
  titleId: string;
  /** Keeps the arrows still, so going on does not drop what was typed. */
  hold: (held: boolean) => void;
}

/** The sheet around a detail; null for one that stands on the page. */
export const DetailSheetContext = createContext<DetailSheet | null>(null);

/** Whether a section belongs to one item's detail, beside its list or in the sheet. */
export const InDetailContext = createContext(false);

export function useInDetail(): boolean {
  return useContext(InDetailContext);
}

export function useInDetailSheet(): boolean {
  return useContext(DetailSheetContext) !== null;
}

/** Tells the sheet that the detail has changes which are not saved. */
export function useUnsavedChanges(unsaved: boolean): void {
  const hold = useContext(DetailSheetContext)?.hold;
  useEffect(() => {
    if (!hold || !unsaved) return;
    hold(true);
    return () => hold(false);
  }, [hold, unsaved]);
}
