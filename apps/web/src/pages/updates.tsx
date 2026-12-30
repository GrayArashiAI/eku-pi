import { REPOSITORY, type UpdateStatusDto } from '@eku-pi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { apiFetch } from '../api/client.js';
import { GithubLink } from '../components/GithubLink.js';
import { Button } from '../components/ui/button.js';
import { Frame, SettingGroup, SettingRow } from '../components/ui/page.js';
import { CodeValue, InlineBanner, SkeletonRows, StatusDot } from '../components/ui/status.js';
import { formatShortDateTime } from './format.js';

const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;

/** What a release changes, and how to install it. */
export function UpdateLinks({ version }: { version: string }) {
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      <GithubLink href={`${REPOSITORY_URL}/releases/tag/v${version}`}>更新内容</GithubLink>
      <GithubLink href={`${REPOSITORY_URL}/blob/main/docs/operations.md#升级`}>更新方法</GithubLink>
    </span>
  );
}

/** The running version and whether GitHub has a newer one. The check takes effect at once. */
export function UpdateBlock() {
  const qc = useQueryClient();
  const statusQ = useQuery({
    queryKey: ['update'],
    queryFn: () => apiFetch<UpdateStatusDto>('/api/update'),
  });
  const checkMut = useMutation({
    mutationFn: () => apiFetch<UpdateStatusDto>('/api/update/check', { method: 'POST' }),
    onSuccess: (status) => {
      qc.setQueryData(['update'], status);
      // A new version is a notification as well, which the rail counts.
      for (const key of ['alerts', 'overview']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });

  if (statusQ.isError) {
    return (
      <InlineBanner tone="destructive" title="版本信息加载失败" detail={statusQ.error.message} />
    );
  }
  const status = statusQ.data;
  if (!status) {
    return (
      <Frame title="更新">
        <SkeletonRows rows={1} />
      </Frame>
    );
  }
  const { current, available, checkedAt } = status;
  return (
    <SettingGroup title="更新">
      <SettingRow
        label="当前版本"
        description={
          <>
            每天自动检查一次，有新版本时会发通知。
            {checkedAt !== null && (
              <span className="block tabular-nums">检查于 {formatShortDateTime(checkedAt)}</span>
            )}
            {available !== null && <UpdateLinks version={available} />}
          </>
        }
        error={
          checkMut.isError && (
            <p className="text-[12px] leading-5 text-[var(--color-destructive-fg)] break-words">
              {checkMut.error.message}
            </p>
          )
        }
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <CodeValue>{current}</CodeValue>
          {available !== null ? (
            <StatusDot tone="info" label={`有新版本 ${available}`} />
          ) : (
            checkedAt !== null && <StatusDot tone="success" label="已是最新版本" />
          )}
          <Button disabled={checkMut.isPending} onClick={() => checkMut.mutate()}>
            <RefreshCw
              className={`w-3.5 h-3.5 ${checkMut.isPending ? 'animate-spin motion-reduce:animate-none' : ''}`}
              strokeWidth={1.75}
            />
            检查更新
          </Button>
        </div>
      </SettingRow>
    </SettingGroup>
  );
}
