import { type MediaDetailDto, type RenditionRelation, VISUAL_KIND_LABELS } from '@eku-pi/shared';
import { useMutation } from '@tanstack/react-query';
import { ImageOff } from 'lucide-react';
import { useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { RecordedModel } from '../../components/ModelName.js';
import { Button } from '../../components/ui/button.js';
import { ConfirmDialog } from '../../components/ui/dialog.js';
import { Fact, Facts, Frame } from '../../components/ui/page.js';
import { CodeValue, InlineBanner, Num, StatusDot, Tag } from '../../components/ui/status.js';
import { SegmentedToggle } from '../../components/ui/toggle.js';
import { formatBytes, formatShortDateTime } from '../format.js';
import { LogsTable } from './DescribeLogs.js';
import { DescribeAgain, DescriptionEditor, DescriptionState } from './DescriptionEditor.js';
import {
  ANALYSIS_ERROR_TEXT,
  id8,
  KIND_TEXT,
  STATUS_TEXT,
  sizeText,
  THIS_ITEM_TEXT,
} from './media-view.js';

const RELATION_TEXT: Record<RenditionRelation, string> = {
  anim_video: '动图转成的视频',
  frame_sheet: '帧拼图',
  video_cache: '视频缓存',
  send_variant: '发送用的压缩版',
};

function Preview({ detail }: { detail: MediaDetailDto }) {
  const [view, setView] = useState<'original' | 'sheet'>('original');
  const sheet = detail.renditions.find((r) => r.relation === 'frame_sheet' && r.cached);
  if (!detail.cached) {
    return (
      <div className="h-32 rounded-[var(--radius-panel)] bg-[var(--color-veil)] flex flex-col items-center justify-center gap-1.5 text-[13px] text-[var(--color-graphite)]">
        <ImageOff className="w-5 h-5" strokeWidth={1.5} aria-hidden="true" />
        文件已清理
      </div>
    );
  }
  const file = `/api/media/${detail.contentId}/file`;
  if (detail.mediaKind === 'video') {
    return (
      <video
        controls
        preload="metadata"
        src={file}
        className="w-full max-h-[360px] rounded-[var(--radius-panel)] bg-[var(--color-veil)] object-contain"
      >
        <track kind="captions" />
      </video>
    );
  }
  return (
    <div className="space-y-2">
      {detail.mediaKind === 'gif' && sheet && (
        <SegmentedToggle
          ariaLabel="预览方式"
          value={view}
          options={[
            { value: 'original', label: '原图' },
            { value: 'sheet', label: '帧拼图' },
          ]}
          onChange={setView}
        />
      )}
      {/* Small pictures and stickers keep their own size: scaled up, they look blurrier than
          what the chat showed. */}
      <div className="min-h-32 rounded-[var(--radius-panel)] bg-[var(--color-veil)] flex items-center justify-center overflow-hidden">
        <img
          src={view === 'sheet' && sheet ? `${file}?rendition=frame_sheet` : file}
          alt={detail.description?.text ?? ''}
          className="max-w-full max-h-[360px] object-contain"
        />
      </div>
    </div>
  );
}

/** Says why a failed auto description does not matter, when the item shows another one. */
function coveredNote(detail: MediaDetailDto): string | null {
  const d = detail.description;
  if (d === null || d.source === 'auto') return null;
  if (detail.describeStatus !== 'failed' && detail.describeStatus !== 'unsupported') return null;
  return `已经有${d.source === 'sticker' ? '表情包说明' : '描述'}，用不到 AI 描述。`;
}

function DetailFields({
  detail,
  onSelect,
}: {
  detail: MediaDetailDto;
  onSelect: (contentId: string) => void;
}) {
  const from = detail.description?.fromContentId ?? null;
  const size = sizeText(detail);
  return (
    <Facts>
      {from !== null && detail.description && (
        <Fact label="沿用的描述">
          <button
            type="button"
            onClick={() => onSelect(from)}
            className="cursor-pointer hover:underline underline-offset-2 decoration-[var(--color-input-edge)]"
          >
            <CodeValue>#{id8(from)}</CodeValue>
          </button>
          <span className="ml-1.5 text-[var(--color-graphite)]">
            {detail.description.source === 'manual' ? '描述' : 'AI 描述'}
          </span>
        </Fact>
      )}
      <Fact label="AI 描述">
        {detail.autoDescription === null ? (
          <span className="text-[var(--color-graphite)]">—</span>
        ) : (
          <span className="break-words">
            {detail.visualKind !== null && (
              <span className="mr-1.5 align-[1px]">
                <Tag>{VISUAL_KIND_LABELS[detail.visualKind]}</Tag>
              </span>
            )}
            {detail.autoDescription}
          </span>
        )}
      </Fact>
      <Fact label="图上文字">
        {detail.autoOcrText === null ? (
          <span className="text-[var(--color-graphite)]">—</span>
        ) : (
          <span className="whitespace-pre-wrap break-words">{detail.autoOcrText}</span>
        )}
      </Fact>
      <Fact label="描述模型">
        {detail.describedBy === null ? (
          <span className="text-[var(--color-graphite)]">—</span>
        ) : (
          <RecordedModel step={detail.describedBy} />
        )}
      </Fact>
      <Fact label="描述时间">
        {detail.describedAt === null ? (
          <span className="text-[var(--color-graphite)]">—</span>
        ) : (
          <span className="tabular-nums">{formatShortDateTime(detail.describedAt)}</span>
        )}
      </Fact>
      <Fact label="AI 描述状态">
        <span className="break-words">
          {STATUS_TEXT[detail.describeStatus]}
          {detail.describeError !== null && (
            <span className="block text-[12px] text-[var(--color-destructive-fg)]">
              {detail.describeError}
            </span>
          )}
          {detail.analysisError !== null && (
            <span className="block text-[12px] text-[var(--color-destructive-fg)]">
              {ANALYSIS_ERROR_TEXT[detail.analysisError] ?? detail.analysisError}
            </span>
          )}
          {coveredNote(detail) !== null && (
            <span className="block text-[12px] text-[var(--color-graphite)]">
              {coveredNote(detail)}
            </span>
          )}
        </span>
      </Fact>
      <Fact label="表情包">
        {detail.sticker === null ? (
          <span className="text-[var(--color-graphite)]">—</span>
        ) : (
          <span>
            {detail.sticker.packName} / <CodeValue>{detail.sticker.shortCode}</CodeValue>
            <span className="ml-1.5 text-[var(--color-graphite)]">
              {detail.sticker.via === 'md5' ? '同一个文件' : '看起来一样'}
            </span>
          </span>
        )}
      </Fact>
      <Fact label="尺寸 / 帧数 / 时长">
        <Num>{size ?? '—'}</Num>
      </Fact>
      <Fact label="文件">
        <ul className="space-y-1.5">
          <FileLine
            label={`原文件（${detail.mimeType}）`}
            byteSize={detail.byteSize}
            cached={detail.mediaKind === 'video' ? null : detail.cached}
          />
          {detail.renditions.map((r) => (
            <FileLine
              key={`${r.relation}-${r.contentId}`}
              label={RELATION_TEXT[r.relation]}
              byteSize={r.byteSize}
              cached={r.cached}
            />
          ))}
        </ul>
      </Fact>
    </Facts>
  );
}

/** cached null: a video's own file, whose presence the item's `cached` does not tell apart. */
function FileLine({
  label,
  byteSize,
  cached,
}: {
  label: string;
  byteSize: number;
  cached: boolean | null;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3">
      <span>{label}</span>
      <span className="flex items-center gap-3">
        <Num>{formatBytes(byteSize)}</Num>
        {cached !== null &&
          (cached ? (
            <StatusDot tone="success" label="还在" />
          ) : (
            <StatusDot tone="neutral" label="已清理" />
          ))}
      </span>
    </li>
  );
}

function Appearances({ detail }: { detail: MediaDetailDto }) {
  if (detail.appearances.length === 0) {
    return <p className="text-[13px] text-[var(--color-graphite)]">没有找到带它的消息</p>;
  }
  return (
    <ul className="divide-y divide-[var(--color-divider)]">
      {detail.appearances.map((a) => (
        <li
          key={a.messageId}
          className="px-4 py-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[13px]"
        >
          <span className="flex items-center gap-2 min-w-0">
            <span className="truncate">{a.groupName}</span>
            <span className="text-[13px] text-[var(--color-graphite)]">m{a.seq}</span>
            {a.direction === 'out' && <Tag>角色发的</Tag>}
          </span>
          <span className="text-[12px] text-[var(--color-graphite)] tabular-nums">
            {formatShortDateTime(a.createdAt)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function DetailView({
  detail,
  onSelect,
  onEdit,
  onDeleted,
}: {
  detail: MediaDetailDto;
  onSelect: (contentId: string) => void;
  onEdit: () => void;
  onDeleted: (contentId: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/media/${detail.contentId}`, { method: 'DELETE' }),
    onSuccess: () => onDeleted(detail.contentId),
    onError: (err) => setRefusal(err.message),
    onSettled: () => setAsking(false),
  });
  const ask = () => {
    const isSticker = detail.sticker?.via === 'md5';
    setRefusal(isSticker ? '表情包在用这张图，先到「表情包」里删除那个表情' : null);
    setAsking(!isSticker);
  };
  return (
    <>
      <DetailFrame
        status={<DescriptionState detail={detail} />}
        action={
          <Button size="sm" variant="ghost" onClick={ask}>
            删除
          </Button>
        }
        title={`${KIND_TEXT[detail.mediaKind]} #${id8(detail.contentId)}`}
        description={`${formatBytes(detail.byteSize)} · 最近出现 ${formatShortDateTime(detail.lastSeenAt)}`}
      >
        <div className="space-y-5">
          {refusal !== null && <InlineBanner tone="destructive" title={refusal} />}
          <Preview detail={detail} />
          <DescriptionEditor detail={detail} onEdit={onEdit} />
          {detail.description === null &&
            detail.cached &&
            (detail.describeStatus === 'none' || detail.describeStatus === 'failed') && (
              <div className="pt-4 border-t border-[var(--color-hairline)]">
                <DescribeAgain detail={detail} />
              </div>
            )}
          <div className="pt-4 border-t border-[var(--color-hairline)]">
            <DetailFields detail={detail} onSelect={onSelect} />
          </div>
        </div>
      </DetailFrame>
      <Frame
        title="出现过的位置"
        help="最近 20 条带有它的消息。"
        body={detail.appearances.length > 0 ? 'list' : 'card'}
      >
        <Appearances detail={detail} />
      </Frame>
      <Frame
        title="看图记录"
        help="最近 20 次描述或重看。"
        body={detail.logs.length > 0 ? 'table' : 'card'}
      >
        <LogsTable logs={detail.logs} />
      </Frame>
      <ConfirmDialog
        open={asking}
        title={`删除${THIS_ITEM_TEXT[detail.mediaKind]}？`}
        description="文件和描述会一起删除，找不回来。对话记录里会显示「文件已清理」。以后再收到时重新保存。"
        confirmLabel="删除"
        busy={deleteMut.isPending}
        onConfirm={() => deleteMut.mutate()}
        onClose={() => setAsking(false)}
      />
    </>
  );
}
