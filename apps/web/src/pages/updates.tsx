import { REPOSITORY, type UpdateStatusDto } from '@eku-pi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api/client.js';
import { GithubLink } from '../components/GithubLink.js';
import { Button } from '../components/ui/button.js';
import { ConfirmDialog } from '../components/ui/dialog.js';
import { Frame, SettingGroup, SettingRow } from '../components/ui/page.js';
import { CodeValue, InlineBanner, SkeletonRows, StatusDot } from '../components/ui/status.js';
import { formatShortDateTime } from './format.js';

const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;
const POLL_MS = 3000;
/** The server is usually back within a minute. After this long the page says where to look. */
const RESTART_MS = 3 * 60_000;

/** What a release changes. */
export function ReleaseLink({ version }: { version: string }) {
  return <GithubLink href={`${REPOSITORY_URL}/releases/tag/v${version}`}>更新内容</GithubLink>;
}

/**
 * Follows an installation. The server is away while its container is replaced. Once another
 * version answers, the page is loaded anew, since its own files belong to the old one.
 */
function useUpdateStatus() {
  const query = useQuery({
    queryKey: ['update'],
    queryFn: () => apiFetch<UpdateStatusDto>('/api/update'),
    refetchInterval: (q) => q.state.data?.installing && POLL_MS,
    // The next poll is the retry, and a failed one shows at once that the server is away.
    retry: false,
  });
  const status = query.data;
  const replacing = useRef<string | null>(null);
  useEffect(() => {
    if (status?.installing) replacing.current = status.current;
    else if (status && replacing.current !== null && replacing.current !== status.current) {
      window.location.reload();
    }
  }, [status]);
  return query;
}

/**
 * The running version, whether GitHub has a newer one, and the button that installs it where an
 * updater container runs. Everything takes effect at once.
 */
export function UpdateBlock({ focused }: { focused: boolean }) {
  const qc = useQueryClient();
  const statusQ = useUpdateStatus();
  const [asking, setAsking] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const checkMut = useMutation({
    mutationFn: () => apiFetch<UpdateStatusDto>('/api/update/check', { method: 'POST' }),
    onSuccess: (status) => {
      qc.setQueryData(['update'], status);
      // A new version is a notification as well, which the rail counts.
      for (const key of ['alerts', 'overview']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  const installMut = useMutation({
    mutationFn: () => apiFetch<UpdateStatusDto>('/api/update/install', { method: 'POST' }),
    onSuccess: (status) => qc.setQueryData(['update'], status),
    onSettled: () => setAsking(false),
  });

  const status = statusQ.data;
  const loaded = status !== undefined;
  useEffect(() => {
    if (focused && loaded) blockRef.current?.scrollIntoView({ block: 'center' });
  }, [focused, loaded]);

  if (!status) {
    return statusQ.isError ? (
      <InlineBanner tone="destructive" title="版本信息加载失败" detail={statusQ.error.message} />
    ) : (
      <Frame title="更新">
        <SkeletonRows rows={1} />
      </Frame>
    );
  }

  const { current, available, checkedAt, canInstall, installing } = status;
  const { sandboxOutdated, canUpdateSandbox } = status;
  const away = installing && statusQ.isError;
  const error = installing
    ? away &&
      Date.now() - statusQ.dataUpdatedAt > RESTART_MS &&
      '等了很久还没有恢复，请在服务器上运行 docker compose logs app 查看原因'
    : (installMut.error?.message ?? checkMut.error?.message ?? status.installError);
  return (
    <div ref={blockRef}>
      <SettingGroup title="更新">
        <SettingRow
          label="当前版本"
          description={
            installing ? (
              '下载完成后会自动重启，重启时角色不能回复消息。'
            ) : (
              <>
                每天自动检查一次，有新版本时会发通知。
                {checkedAt !== null && (
                  <span className="block tabular-nums">
                    检查于 {formatShortDateTime(checkedAt)}
                  </span>
                )}
                {sandboxOutdated && (
                  <span className="block">
                    沙盒的版本和程序不一样，可能是上次更新时没有下载成功。
                  </span>
                )}
                {(available !== null || sandboxOutdated) && (
                  <span className="flex flex-wrap gap-x-4 gap-y-1">
                    {available !== null && <ReleaseLink version={available} />}
                    {!canInstall && !(available === null && canUpdateSandbox) && (
                      <GithubLink href={`${REPOSITORY_URL}/blob/main/docs/operations.md#升级`}>
                        更新方法
                      </GithubLink>
                    )}
                  </span>
                )}
              </>
            )
          }
          error={
            error && (
              <p className="text-[12px] leading-5 text-[var(--color-destructive-fg)] break-words">
                {error}
              </p>
            )
          }
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <CodeValue>{current}</CodeValue>
            {installing ? (
              <StatusDot
                tone="info"
                busy
                label={away ? '正在重新启动' : `正在下载${canInstall ? ` ${available}` : '新版本'}`}
              />
            ) : (
              <>
                {available !== null ? (
                  <StatusDot tone="info" label={`有新版本 ${available}`} />
                ) : (
                  checkedAt !== null &&
                  !sandboxOutdated && <StatusDot tone="success" label="已是最新版本" />
                )}
                <Button
                  disabled={checkMut.isPending}
                  onClick={() => {
                    installMut.reset();
                    checkMut.mutate();
                  }}
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${checkMut.isPending ? 'animate-spin motion-reduce:animate-none' : ''}`}
                    strokeWidth={1.75}
                  />
                  检查更新
                </Button>
                {(canInstall || canUpdateSandbox) && (
                  <Button variant="primary" onClick={() => setAsking(true)}>
                    {canInstall ? '更新' : '更新沙盒'}
                  </Button>
                )}
              </>
            )}
          </div>
        </SettingRow>
      </SettingGroup>
      <ConfirmDialog
        open={asking}
        title={canInstall ? `更新到 ${available}` : '更新沙盒'}
        description="会下载新版本并重新启动。重启时角色不能回复消息，后台也会断开一会儿。"
        confirmLabel="更新"
        tone="primary"
        busy={installMut.isPending}
        onConfirm={() => {
          checkMut.reset();
          installMut.mutate();
        }}
        onClose={() => setAsking(false)}
      />
    </div>
  );
}
