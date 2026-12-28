/** One number of a character, as the editor shows it. */
export interface ParamSpec {
  label: string;
  /** What it changes, and which way. */
  description?: string;
  /** Bounds of the server schema; it stays the authority. */
  min: number;
  max: number;
  step: number;
  /** Decimals shown and kept; 2 when not given, 0 for whole numbers. */
  precision?: number;
  /** A bar a score has to pass, set from 少 to 多 without its number: the lower it is, the more. */
  isThreshold?: boolean;
}

/** An edit: a number sets the field, null removes the stored override. */
export type ParamEdits<K extends string> = Partial<Record<K, number | null>>;

/** The numbers of one config with the edits on them. */
export interface ParamSource<K extends string> {
  specs: Record<K, ParamSpec>;
  /** What a field starts from: the character's value. */
  currentOf: (key: K) => number;
  defaultOf: (key: K) => number;
  edits: ParamEdits<K>;
  onEdit: (next: ParamEdits<K>) => void;
}

/** A number as the editor shows it: at most `precision` decimals, no trailing zeros. */
export function shownNumber(value: number, precision = 2): number {
  return Number(value.toFixed(precision));
}

/** The number a field shows: the edit, or the default once its override is to be removed. */
export function editedNumber<K extends string>(source: ParamSource<K>, key: K): number {
  const edit = source.edits[key];
  const value = edit === null ? source.defaultOf(key) : (edit ?? source.currentOf(key));
  return shownNumber(value, source.specs[key].precision);
}

/**
 * The edits after a number was entered. Entering the default removes the override, so the field
 * keeps following it.
 */
export function withNumber<K extends string>(
  source: ParamSource<K>,
  key: K,
  next: number,
): ParamEdits<K> {
  const isDefault = next === shownNumber(source.defaultOf(key), source.specs[key].precision);
  return { ...source.edits, [key]: isDefault ? null : next };
}

/** The default while the field shows another number, null otherwise. */
export function otherDefault<K extends string>(source: ParamSource<K>, key: K): number | null {
  const fallback = shownNumber(source.defaultOf(key), source.specs[key].precision);
  return editedNumber(source, key) === fallback ? null : fallback;
}
