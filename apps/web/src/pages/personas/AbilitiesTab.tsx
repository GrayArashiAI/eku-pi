import type { SandboxHealthStatus } from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiFetch } from '../../api/client.js';
import { Frame } from '../../components/ui/page.js';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { InlineBanner } from '../../components/ui/status.js';
import { HelpTip } from '../../components/ui/tip.js';
import { Checkbox, Switch } from '../../components/ui/toggle.js';
import { useStickerPacks } from '../stickers/use-sticker-packs.js';
import { ABILITY_LABELS, type AbilityKey, abilityBlock, workspaceProblem } from './abilities.js';
import type { Capabilities } from './persona-draft.js';

const WORKSPACE_OPTIONS: ReadonlyArray<SelectOption & { value: Capabilities['workspace'] }> = [
  { value: 'off', label: '不用' },
  { value: 'files', label: '读写和发送文件' },
  { value: 'commands', label: '文件和运行命令' },
];

interface Ability {
  key: AbilityKey;
  help?: string;
}

const SENDING: readonly Ability[] = [
  { key: 'splitMessages', help: '按空行拆成多条短消息发出。' },
  { key: 'allowReplyQuote', help: '要不要引用、引用哪条由角色自己决定。' },
  { key: 'allowMention', help: '对方会收到通知。账号要开着「自动使用 Markdown」才能 @。' },
  { key: 'allowLinkCard', help: '把 B 站视频或网页发成带标题、简介和封面的卡片。' },
  { key: 'allowUnsend', help: '只能撤回自己 2 分钟内发的消息。' },
];

const READING: readonly Ability[] = [
  { key: 'mediaInspectEnabled', help: '再看一遍聊天和合并转发里的图片、视频，找细节或回答追问。' },
  {
    key: 'groupInfoEnabled',
    help: '看群简介、群公告、成员和自己的头像。群简介和公告要机器人有相应的 QQ 接口权限。',
  },
  { key: 'joinNotices' },
  { key: 'leaveNotices' },
];

const ONLINE: readonly Ability[] = [
  { key: 'webSearchEnabled', help: '用哪个搜索服务，在模型组合的「联网搜索」里选。' },
  { key: 'fetchUrlEnabled', help: '读网页正文、打开网上的图片，打开的图片可以发到聊天里。' },
  {
    key: 'bilibiliEnabled',
    help: '搜索视频，看视频的信息和字幕，也会认出群里分享的 B 站小程序卡片。',
  },
  { key: 'xPostEnabled', help: '看单条推文的内容。通过 FxTwitter 的公开接口读取，不需要登录。' },
  {
    key: 'douyinEnabled',
    help: '看视频和图文的文案、作者和点赞数，部分视频还能看到抖音整理的章节要点。',
  },
];

const TIMING: readonly Ability[] = [
  {
    key: 'wakeupEnabled',
    help: '让角色能给自己定时。关闭后角色定的唤醒到点也不唤醒，你在「定时唤醒」页定的照常。',
  },
];

export function AbilitiesTab({
  capabilities,
  onCapabilities,
  packIds,
  onPack,
}: {
  capabilities: Capabilities;
  onCapabilities: (change: Partial<Capabilities>) => void;
  packIds: readonly string[];
  onPack: (id: string, on: boolean) => void;
}) {
  const packsQ = useStickerPacks();
  const sandboxQ = useQuery({
    queryKey: ['sandbox-status'],
    queryFn: () => apiFetch<SandboxHealthStatus>('/api/sandbox/status'),
  });
  const packs = packsQ.data?.stickerPacks ?? [];
  const problem = workspaceProblem(capabilities.workspace, sandboxQ.data);

  const switches = (abilities: readonly Ability[]) =>
    abilities.map(({ key, help }) => {
      const block = abilityBlock(key, capabilities);
      return (
        <div key={key}>
          <Switch
            // What it does now: a switch that waits for another one is off until then.
            checked={capabilities[key] && block === null}
            disabled={block !== null}
            onChange={(on) => onCapabilities({ [key]: on })}
            label={ABILITY_LABELS[key]}
            help={help}
          />
          {block !== null && <Note>{block}</Note>}
        </div>
      );
    });

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-8 [&>section]:flex [&>section]:flex-col [&>section>div:last-child]:grow">
        <Frame title="发消息">
          <div className="space-y-3">{switches(SENDING)}</div>
        </Frame>
        <Frame title="看聊天">
          <div className="space-y-3">
            {switches(READING)}
            <Note>记下的进群、退群通知角色会看到，也可能因此说话。</Note>
          </div>
        </Frame>
        <Frame title="上网">
          <div className="space-y-3">{switches(ONLINE)}</div>
        </Frame>
        <Frame title="工作区和定时">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <span className="inline-flex items-center gap-1 text-[13px]">
                工作区
                <HelpTip content="每个对话有自己的工作区，在隔离的沙盒里，命令也只在那里运行。共享区域的文件，所有对话都能读。" />
              </span>
              <div className="w-40">
                <Select
                  ariaLabel="工作区"
                  value={capabilities.workspace}
                  options={[...WORKSPACE_OPTIONS]}
                  onChange={(v) => onCapabilities({ workspace: v as Capabilities['workspace'] })}
                />
              </div>
            </div>
            {problem !== null && <InlineBanner tone="warning" title={problem} />}
            {switches(TIMING)}
          </div>
        </Frame>
      </div>

      <Frame title="可用表情包" help="没选中的不能发，但收到同样的图时仍然用表情包里的说明。">
        {packs.length === 0 ? (
          <p className="text-[13px] text-[var(--color-graphite)]">
            {packsQ.isLoading ? '加载中…' : packsQ.isError ? '表情包加载失败' : '还没有表情包'}
          </p>
        ) : (
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            {packs.map((pack) => (
              <Checkbox
                key={pack.id}
                label={`${pack.name}（${pack.stickers.length}）`}
                checked={packIds.includes(pack.id)}
                onChange={(on) => onPack(pack.id, on)}
              />
            ))}
          </div>
        )}
      </Frame>
    </div>
  );
}

/** What holds for the switches above it, under their labels. */
function Note({ children }: { children: ReactNode }) {
  return (
    <p className="pl-[34px] text-[12px] leading-[18px] text-[var(--color-graphite)]">{children}</p>
  );
}
