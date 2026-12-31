import { MoreHorizontal } from 'lucide-react';
import { MenuButton, type MenuItem } from './menu.js';

/** What can be done with one row, behind a button at its end. */
export function RowMenu({
  label,
  itemId,
  items,
}: {
  /** Whose actions they are, for screen readers. */
  label: string;
  /** Marks the row for the detail sheet, which comes back to it. */
  itemId?: string;
  items: ReadonlyArray<MenuItem | false>;
}) {
  return (
    <MenuButton
      label={`${label}的操作`}
      items={items.filter((item) => item !== false)}
      align="right"
      size="icon"
      variant="ghost"
      className="-my-1"
      data-detail-item={itemId}
    >
      <MoreHorizontal className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
    </MenuButton>
  );
}
