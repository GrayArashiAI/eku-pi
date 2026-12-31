import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { readUsage } from '../../api/files.js';
import { FILES_KEY } from '../../components/files.js';
import { Button } from '../../components/ui/button.js';
import { SearchInput } from '../../components/ui/input.js';
import { Select } from '../../components/ui/select.js';
import { Meter, StatusDot } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import type { useSearchText } from '../../components/use-search-text.js';
import { formatBytes } from '../format.js';
import type { FileItem } from './places.js';
import { SORT_LABELS, type Sorting, type SortKey, sortedBy } from './sorting.js';

export type View = 'list' | 'grid';

function Usage({ place }: { place: string }) {
  const { data } = useQuery({
    queryKey: [FILES_KEY, place, 'usage'],
    queryFn: () => readUsage(place),
    refetchOnWindowFocus: true,
  });
  if (!data) return null;
  const { byteLength, quotaBytes } = data;
  if (byteLength === null) return <StatusDot tone="warning" label="空间已满" />;
  return (
    <span className="inline-flex items-center gap-2 text-[12px] tabular-nums whitespace-nowrap text-[var(--color-graphite)]">
      <span className="w-14">
        <Meter share={byteLength / quotaBytes} />
      </span>
      {`已用 ${formatBytes(byteLength)}，共 ${formatBytes(quotaBytes)}`}
    </span>
  );
}

const SORT_OPTIONS = Object.entries(SORT_LABELS).map(([value, label]) => ({ value, label }));

/** What changes how the files are shown. While some are ticked, what can be done with them. */
export function Toolbar({
  place,
  search,
  sorting,
  onSort,
  view,
  onView,
  selected,
  isAll,
  actions,
  onSelectAll,
  onClear,
}: {
  place: string;
  search: ReturnType<typeof useSearchText>;
  sorting: Sorting;
  onSort: (sorting: Sorting) => void;
  view: View;
  onView: (view: View) => void;
  selected: readonly FileItem[];
  /** Everything that is shown is ticked. */
  isAll: boolean;
  /** For the ticked ones. */
  actions: ReadonlyArray<{ label: string; onSelect: () => void }>;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  const picking = selected.length > 0;
  const bytes = selected.reduce((sum, { byteLength }) => sum + (byteLength ?? 0), 0);
  const Arrow = sorting.descending ? ArrowDown : ArrowUp;
  const direction = sorting.descending ? '改成升序' : '改成降序';
  return (
    <div className="relative">
      {/* It keeps its place under the bar, so that ticking a file moves nothing. */}
      <div
        className={`flex flex-wrap items-center gap-x-2 gap-y-2 min-h-7 pointer-coarse:min-h-9 ${picking ? 'invisible' : ''}`}
      >
        <SearchInput
          className="w-full @md:w-52"
          aria-label="按名字搜索"
          placeholder="按名字搜索"
          maxLength={100}
          {...search.inputProps}
        />
        <div className="flex items-center gap-1">
          <div className="w-24">
            <Select
              ariaLabel="排序"
              value={sorting.key}
              options={SORT_OPTIONS}
              onChange={(key) => {
                if (key !== sorting.key) onSort(sortedBy(sorting, key as SortKey));
              }}
            />
          </div>
          <Button
            size="icon"
            variant="ghost"
            aria-label={direction}
            title={direction}
            onClick={() => onSort({ ...sorting, descending: !sorting.descending })}
          >
            <Arrow className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </div>
        <SegmentedToggle
          ariaLabel="显示方式"
          value={view}
          options={[
            { value: 'list', label: '列表' },
            { value: 'grid', label: '网格' },
          ]}
          onChange={onView}
        />
        <div className="@2xl:ml-auto">
          <Usage place={place} />
        </div>
      </div>
      {picking && (
        <div
          role="toolbar"
          aria-label="选中的文件"
          className="absolute inset-0 flex items-center gap-0.5 -ml-1.5"
        >
          <Button
            size="icon"
            variant="ghost"
            aria-label="取消选择"
            title="取消选择"
            onClick={onClear}
          >
            <X className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
          <span role="status" className="mr-auto pl-1 truncate font-medium tabular-nums">
            {`已选 ${selected.length} 项`}
            {bytes > 0 && (
              <span className="hidden @md:inline font-normal text-[var(--color-graphite)]">
                {`，${formatBytes(bytes)}`}
              </span>
            )}
          </span>
          {!isAll && (
            <Button variant="ghost" className="max-@md:hidden" onClick={onSelectAll}>
              全选
            </Button>
          )}
          {actions.map(({ label, onSelect }) => (
            <Button key={label} variant="ghost" className="max-@md:px-1.5" onClick={onSelect}>
              {label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
