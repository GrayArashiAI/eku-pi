import {
  JUDGMENT_REASON_TEXTS,
  type JudgmentLogDetail,
  type MessageJudgment,
  type TranscriptJudgments,
} from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import { Braces } from 'lucide-react';
import { createContext, useContext, useState } from 'react';
import { apiFetch } from '../../api/client.js';
import { Button } from '../../components/ui/button.js';
import { InlineBanner } from '../../components/ui/status.js';
import { adjustHref } from './reasons.js';
import { CodeWell } from './StepRow.js';

/** What is known of the messages in the shown chat, and the character that answers them. */
export const JudgmentsContext = createContext<{
  judgments: TranscriptJudgments;
  personaId: string | null;
}>({ judgments: {}, personaId: null });

function RawJudgment({ logId }: { logId: string }) {
  const q = useQuery({
    queryKey: ['judgment-log', logId],
    queryFn: () => apiFetch<JudgmentLogDetail>(`/api/judgment/logs/${logId}`),
    staleTime: Number.POSITIVE_INFINITY,
  });
  if (q.isError) return <InlineBanner tone="destructive" title={q.error.message} />;
  if (!q.data) return <p>正在读取</p>;
  return <CodeWell text={JSON.stringify(q.data, null, 2)} />;
}

/** Why a message was answered or left, with the way to change it and the record behind it. */
export function ReasonLine({
  judgment,
  className = '',
}: {
  judgment: MessageJudgment;
  className?: string;
}) {
  const [raw, setRaw] = useState(false);
  const { personaId } = useContext(JudgmentsContext);
  const href = personaId && adjustHref(judgment, personaId);
  return (
    <div className="text-[13px] leading-5 text-[var(--color-graphite)]">
      <div className={`flex flex-wrap items-center gap-x-2 min-h-6 ${className}`}>
        {JUDGMENT_REASON_TEXTS[judgment.reason]}
        {href && (
          <a
            href={href}
            className="pointer-coarse:py-2 text-[var(--color-ink)] underline decoration-[var(--color-input-edge)] hover:decoration-[var(--color-ink)]"
          >
            调整
          </a>
        )}
        {judgment.logId !== null && (
          <Button
            size="sm"
            variant="ghost"
            className="!w-6 !px-0 -ml-1"
            aria-pressed={raw}
            aria-label="判断记录"
            title={raw ? '收起判断记录' : '查看判断记录'}
            onClick={() => setRaw(!raw)}
          >
            <Braces className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
          </Button>
        )}
      </div>
      {raw && judgment.logId !== null && (
        <div className="py-1">
          <RawJudgment logId={judgment.logId} />
        </div>
      )}
    </div>
  );
}
