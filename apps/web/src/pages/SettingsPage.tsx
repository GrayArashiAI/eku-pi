import type { AppSettings, BilibiliStatusDto, SettingsResponse } from '@eku-pi/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ApiError, type ApiIssue, apiFetch } from '../api/client.js';
import { Button, InlineConfirmButton } from '../components/ui/button.js';
import { Combobox } from '../components/ui/combobox.js';
import { Input, NumberStepper } from '../components/ui/input.js';
import { Frame, PageHeader, SettingGroup, SettingRow } from '../components/ui/page.js';
import { CodeValue, InlineBanner, SkeletonRows, StatusDot } from '../components/ui/status.js';
import { Checkbox, Switch } from '../components/ui/toggle.js';
import { formatShortDateTime } from './format.js';
import { UpdateBlock } from './updates.js';

type DownloadKind = AppSettings['media']['downloadKinds'][number];

interface NumberFieldSpec {
  path: string;
  label: string;
  help: string;
  /** Bounds and step in display units; the server schema stays the authority. */
  min: number;
  max: number;
  step: number;
  /** Stored value = display value × scale. */
  scale?: number;
  get: (s: AppSettings) => number;
  set: (s: AppSettings, value: number) => AppSettings;
}

function gatewayField(
  key: keyof AppSettings['gateway'],
  spec: Omit<NumberFieldSpec, 'path' | 'get' | 'set'>,
): NumberFieldSpec {
  return {
    ...spec,
    path: `gateway.${key}`,
    get: (s) => s.gateway[key],
    set: (s, value) => ({ ...s, gateway: { ...s.gateway, [key]: value } }),
  };
}

const REPLY_FIELDS: NumberFieldSpec[] = [
  gatewayField('initialContextMessages', {
    label: '首轮带入消息数',
    help: '对话第一次运行时，或因系统提示变化开启新会话时，带入的最近消息条数，含角色自己的发言。',
    min: 0,
    max: 200,
    step: 10,
  }),
  gatewayField('maxDeliveredMessages', {
    label: '每轮最多带入',
    help: '一轮开始、中途插入消息或发送前退回时，最多带入的新消息条数；更早的只告诉模型省略了几条，需要回复的消息总会带入。',
    min: 1,
    max: 500,
    step: 10,
  }),
  gatewayField('triggerMaxAgeSec', {
    label: '回复时限（分钟）',
    help: '超过这个时长的唤醒消息（@ 或叫名字）只保存，不再回复。等待合并消息和等上一轮结束的时间不算在内。',
    min: 1,
    max: 1440,
    step: 1,
    scale: 60,
  }),
  gatewayField('sendApprovalWaitSec', {
    label: '发送前等你同意（秒）',
    help: '回答后台消息时，角色要往聊天里发消息，会先在「对话记录」里问你。超过这个时长还没有回答，又有别的消息要回复，就不发了。',
    min: 10,
    max: 3600,
    step: 10,
  }),
];

const CACHE_FIELD: NumberFieldSpec = {
  path: 'media.cacheMaxBytes',
  label: '媒体缓存上限（GB）',
  help: '超过后先删最久没有出现过的文件，描述会留下。',
  min: 1,
  max: 1000,
  step: 1,
  scale: 1_000_000_000,
  get: (s) => s.media.cacheMaxBytes,
  set: (s, value) => ({ ...s, media: { ...s.media, cacheMaxBytes: value } }),
};

const SESSDATA_PATTERN = /^[A-Za-z0-9%,*._-]{1,512}$/;

const SESSDATA_HELP =
  '在浏览器登录 B 站后，从 Cookie 里复制 SESSDATA 的值。约半年有效，在 B 站 App 的「登录设备」里退出这次登录会提前失效。字幕需要它。';

const DOWNLOAD_KIND_OPTIONS: Array<{ value: DownloadKind; label: string }> = [
  { value: 'image', label: '图片' },
  { value: 'gif', label: '动图' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '语音' },
  { value: 'file', label: '文件' },
];

const LABEL_BY_PATH = new Map<string, string>([
  ['timeZone', '时区'],
  ['media.downloadKinds', '自动下载'],
  ...[...REPLY_FIELDS, CACHE_FIELD].map((f): [string, string] => [f.path, f.label]),
]);

function timeZoneOptions(): string[] {
  const zones = Intl.supportedValuesOf('timeZone');
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
}

const TIME_ZONE_OPTIONS = timeZoneOptions();

/** An issue on a list entry (`media.downloadKinds.1`) belongs to the list's field. */
function issueField(path: readonly string[]): string {
  for (let n = path.length; n > 0; n--) {
    const key = path.slice(0, n).join('.');
    if (LABEL_BY_PATH.has(key)) return key;
  }
  return path.join('.');
}

function issueText(issue: ApiIssue): string {
  const key = issueField(issue.path);
  const label = LABEL_BY_PATH.get(key) ?? key;
  return label ? `${label}：${issue.message}` : issue.message;
}

function sessdataStatus(s: BilibiliStatusDto['sessdata']) {
  if (!s.configured) return <StatusDot tone="neutral" label="未设置" />;
  if (s.expiredAt !== null) return <StatusDot tone="destructive" label="已失效" />;
  return <StatusDot tone="success" label="有效" />;
}

function RowError({ children }: { children: ReactNode }) {
  return (
    <p className="text-[12px] leading-5 text-[var(--color-destructive-fg)] break-words">
      {children}
    </p>
  );
}

/**
 * yt-dlp and ffmpeg as the server last found them, and the Bilibili login cookie. Each action
 * here takes effect at once, apart from the settings form.
 */
function BilibiliStatusBlock() {
  const qc = useQueryClient();
  const [value, setValue] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const statusQ = useQuery({
    queryKey: ['bilibili-status'],
    queryFn: () => apiFetch<BilibiliStatusDto>('/api/bilibili/status'),
  });

  const onStatus = (message: string) => (res: BilibiliStatusDto) => {
    qc.setQueryData(['bilibili-status'], res);
    setError(null);
    setFeedback(message);
  };
  const onError = (e: Error) => {
    setFeedback(null);
    setError(e.message);
  };

  const probeMut = useMutation({
    mutationFn: () => apiFetch<BilibiliStatusDto>('/api/bilibili/probe', { method: 'POST' }),
    onSuccess: (res) =>
      onStatus(res.ytDlp.available ? '已重新检测，yt-dlp 可用' : '已重新检测，yt-dlp 不可用')(res),
    onError,
  });
  const saveMut = useMutation({
    mutationFn: (next: string) =>
      apiFetch<BilibiliStatusDto>('/api/bilibili/sessdata', {
        method: 'PUT',
        body: JSON.stringify({ value: next }),
      }),
    onSuccess: (res, sent) => {
      setValue((now) => (now === sent ? '' : now));
      onStatus('SESSDATA 已保存')(res);
    },
    onError,
  });
  const clearMut = useMutation({
    mutationFn: () => apiFetch<BilibiliStatusDto>('/api/bilibili/sessdata', { method: 'DELETE' }),
    onSuccess: onStatus('SESSDATA 已删除'),
    onError,
  });

  const submit = () => {
    if (value === '') return;
    setFeedback(null);
    setError(null);
    if (!SESSDATA_PATTERN.test(value)) {
      setInputError('SESSDATA 只含字母、数字和 % , * . _ -，不带空格，最多 512 个字符');
      return;
    }
    setInputError(null);
    saveMut.mutate(value);
  };

  if (statusQ.isError) {
    return (
      <InlineBanner
        tone="destructive"
        title="B 站工具状态加载失败"
        detail={statusQ.error.message}
      />
    );
  }
  const status = statusQ.data;
  if (!status) {
    return (
      <Frame title="B 站">
        <SkeletonRows rows={2} />
      </Frame>
    );
  }
  const { ytDlp, ffmpeg, sessdata } = status;
  const busy = probeMut.isPending || saveMut.isPending || clearMut.isPending;

  return (
    <div className="space-y-4">
      {status.blockedUntil !== null && (
        <InlineBanner
          tone="warning"
          title={`B 站拦截了请求，${formatShortDateTime(status.blockedUntil)} 前暂停`}
        />
      )}
      {status.searchBlockedUntil !== null && (
        <InlineBanner
          tone="warning"
          title={`B 站拒绝了搜索，${formatShortDateTime(status.searchBlockedUntil)} 前暂停搜索`}
        />
      )}
      {ytDlp.lastSpawnError !== null && (
        <InlineBanner
          tone="warning"
          title={`yt-dlp 上次启动失败：${ytDlp.lastSpawnError}，检查后点重新检测`}
        />
      )}
      {error && <InlineBanner tone="destructive" title={error} />}
      {feedback && <InlineBanner tone="success" title={feedback} />}

      <SettingGroup
        title="B 站"
        description="B 站视频工具通过 yt-dlp 读视频信息、搜索和字幕；没有字幕时用 ffmpeg 压缩音频再交给语音转文字的模型。这里的操作立即生效。"
      >
        <SettingRow
          label="yt-dlp"
          description={
            ytDlp.checkedAt !== null && (
              <span className="tabular-nums">检测于 {formatShortDateTime(ytDlp.checkedAt)}</span>
            )
          }
          error={!ytDlp.available && ytDlp.error !== null && <RowError>{ytDlp.error}</RowError>}
        >
          <div className="flex flex-wrap items-center gap-2.5">
            {ytDlp.version !== null && <CodeValue>{ytDlp.version}</CodeValue>}
            <StatusDot
              tone={ytDlp.available ? 'success' : 'destructive'}
              label={ytDlp.available ? '可用' : '不可用'}
            />
            <Button disabled={busy} onClick={() => probeMut.mutate()}>
              <RefreshCw
                className={`w-3.5 h-3.5 ${probeMut.isPending ? 'animate-spin motion-reduce:animate-none' : ''}`}
                strokeWidth={1.75}
              />
              重新检测
            </Button>
          </div>
        </SettingRow>
        <SettingRow
          label="ffmpeg"
          description={ffmpeg.available ? undefined : '没有它就不能把视频的音频转成文字。'}
        >
          <StatusDot
            tone={ffmpeg.available ? 'success' : 'destructive'}
            label={ffmpeg.available ? '可用' : '不可用'}
          />
        </SettingRow>
        <SettingRow
          label="登录（SESSDATA）"
          description={
            <>
              {SESSDATA_HELP}
              <span className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
                {sessdataStatus(sessdata)}
                {sessdata.mask !== null && <CodeValue>{sessdata.mask}</CodeValue>}
                {sessdata.updatedAt !== null && (
                  <span>保存于 {formatShortDateTime(sessdata.updatedAt)}</span>
                )}
                {sessdata.expiredAt !== null && (
                  <span className="text-[var(--color-destructive-fg)]">
                    失效于 {formatShortDateTime(sessdata.expiredAt)}
                  </span>
                )}
              </span>
            </>
          }
          error={inputError && <RowError>{inputError}</RowError>}
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full sm:w-52">
              <Input
                type="password"
                aria-label="SESSDATA"
                autoComplete="off"
                spellCheck={false}
                placeholder={sessdata.configured ? '粘贴新的值替换' : '粘贴 SESSDATA 的值'}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setInputError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            </div>
            <Button disabled={busy || value === ''} onClick={submit}>
              {saveMut.isPending ? '保存中…' : '保存'}
            </Button>
            {sessdata.configured && (
              <InlineConfirmButton
                confirmLabel="确认删除"
                ariaLabel="删除 SESSDATA"
                disabled={busy}
                onConfirm={() => clearMut.mutate()}
              >
                删除
              </InlineConfirmButton>
            )}
          </div>
        </SettingRow>
      </SettingGroup>
    </div>
  );
}

/** The settings that are saved together; every one applies to all chats. */
function SettingsForm({ saved, systemTimeZone }: { saved: AppSettings; systemTimeZone: string }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<AppSettings | null>(null);
  const [issues, setIssues] = useState<readonly ApiIssue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const current = draft ?? saved;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(saved);

  const clearErrors = () => {
    setIssues([]);
    setError(null);
  };

  const saveMut = useMutation({
    mutationFn: (next: AppSettings) =>
      apiFetch<SettingsResponse>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(next),
      }),
    onSuccess: (res, sent) => {
      qc.setQueryData(['settings'], res);
      setDraft((now) => (now === sent ? null : now));
      clearErrors();
      setFeedback('设置已保存');
    },
    onError: (e) => {
      setFeedback(null);
      if (e instanceof ApiError && e.issues.length > 0) {
        setIssues(e.issues);
        setError('保存失败，请修正标出的项');
      } else {
        setIssues([]);
        setError(e.message);
      }
    },
  });

  const edit = (next: AppSettings, path: string) => {
    setDraft(next);
    setFeedback(null);
    const rest = issues.filter((i) => issueField(i.path) !== path);
    setIssues(rest);
    if (rest.length === 0) setError(null);
  };

  const renderError = (path: string) => {
    const text = issues
      .filter((i) => issueField(i.path) === path)
      .map((i) => i.message)
      .join('；');
    return text ? <RowError>{text}</RowError> : null;
  };

  const renderNumber = (f: NumberFieldSpec) => {
    const scale = f.scale ?? 1;
    return (
      <SettingRow key={f.path} label={f.label} description={f.help} error={renderError(f.path)}>
        <NumberStepper
          ariaLabel={f.label}
          value={f.get(current) / scale}
          min={f.min}
          max={f.max}
          step={f.step}
          precision={f.scale ? 2 : 0}
          onChange={(v) => edit(f.set(current, Math.round(v * scale)), f.path)}
        />
      </SettingRow>
    );
  };

  return (
    <form
      className="page-stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft) saveMut.mutate(draft);
      }}
    >
      <SettingGroup title="消息与回复">
        <SettingRow
          label="时区"
          description="发给模型的聊天时间按这个时区显示，留空则跟随系统。修改后各对话下一轮重新加载设定。"
          error={renderError('timeZone')}
        >
          <Combobox
            className="w-full sm:w-64"
            ariaLabel="时区"
            value={current.timeZone ?? ''}
            options={TIME_ZONE_OPTIONS}
            placeholder={`跟随系统（${systemTimeZone}）`}
            emptyText="没有匹配的时区"
            toggleLabel="展开时区列表"
            onChange={(v) => edit({ ...current, timeZone: v === '' ? null : v }, 'timeZone')}
          />
        </SettingRow>
        {REPLY_FIELDS.map(renderNumber)}
      </SettingGroup>

      <SettingGroup title="附件">
        <SettingRow
          label="自动下载"
          description="收到消息后立即保存这些类型的附件，QQ 的下载链接过期后就无法再取回。没有启用接入的对话只保存文字。"
          error={renderError('media.downloadKinds')}
        >
          <fieldset aria-label="自动下载" className="flex flex-wrap gap-x-4 gap-y-2.5">
            {DOWNLOAD_KIND_OPTIONS.map((opt) => (
              <Checkbox
                key={opt.value}
                label={opt.label}
                checked={current.media.downloadKinds.includes(opt.value)}
                onChange={(checked) => {
                  const kinds = current.media.downloadKinds;
                  edit(
                    {
                      ...current,
                      media: {
                        ...current.media,
                        downloadKinds: checked
                          ? [...kinds, opt.value]
                          : kinds.filter((k) => k !== opt.value),
                      },
                    },
                    'media.downloadKinds',
                  );
                }}
              />
            ))}
          </fieldset>
        </SettingRow>
        {renderNumber(CACHE_FIELD)}
      </SettingGroup>

      <SettingGroup title="对话记录">
        <SettingRow label="显示回复原因" description="显示角色为什么回、为什么没回一条消息。">
          <Switch
            ariaLabel="显示回复原因"
            checked={current.transcript.showReasons}
            onChange={(showReasons) =>
              edit({ ...current, transcript: { showReasons } }, 'transcript.showReasons')
            }
          />
        </SettingRow>
      </SettingGroup>

      {error && (
        <InlineBanner
          tone="destructive"
          title={error}
          detail={issues.length > 0 ? issues.map(issueText).join('；') : undefined}
        />
      )}
      {feedback && <InlineBanner tone="success" title={feedback} />}

      <div className="flex justify-end gap-2">
        {dirty && (
          <Button
            variant="ghost"
            disabled={saveMut.isPending}
            onClick={() => {
              setDraft(null);
              clearErrors();
            }}
          >
            撤销修改
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={!dirty || saveMut.isPending}>
          {saveMut.isPending ? '保存中…' : '保存设置'}
        </Button>
      </div>
    </form>
  );
}

/** `target`: "update" opens the page at the version block. */
export function SettingsPage({ target }: { target?: string }) {
  const settingsQ = useQuery({
    queryKey: ['settings'],
    queryFn: () => apiFetch<SettingsResponse>('/api/settings'),
  });

  return (
    <div className="max-w-[960px] mx-auto space-y-6">
      <PageHeader title="系统设置" description="所有对话共用的设置。" />

      {settingsQ.isError && (
        <InlineBanner tone="destructive" title="设置加载失败" detail={settingsQ.error.message} />
      )}
      {settingsQ.isLoading && (
        <Frame>
          <SkeletonRows rows={4} />
        </Frame>
      )}
      {settingsQ.data && (
        <SettingsForm
          saved={settingsQ.data.settings}
          systemTimeZone={settingsQ.data.systemTimeZone}
        />
      )}

      <div className="pt-5">
        <BilibiliStatusBlock />
      </div>
      <div className="pt-5">
        <UpdateBlock focused={target === 'update' && !settingsQ.isLoading} />
      </div>
    </div>
  );
}
