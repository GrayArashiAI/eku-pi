import { DEFAULT_PERSONA_CAPABILITIES, HABIT_WINDOW } from '@eku-pi/shared';
import type { Ref } from 'react';
import { Field, Input, Textarea } from '../../components/ui/input.js';
import { Frame, SettingGroup } from '../../components/ui/page.js';
import { Switch } from '../../components/ui/toggle.js';
import { ParamRows } from './ParamRows.js';
import type { ParamSpec } from './params.js';
import type { Capabilities } from './persona-draft.js';

export interface Profile {
  name: string;
  aliases: string;
  systemPrompt: string;
  background: string;
}

type HabitKey = 'habitRepeats' | 'habitLongChars';

const HABITS: readonly HabitKey[] = ['habitRepeats', 'habitLongChars'];

const HABIT_FIELDS: Record<HabitKey, ParamSpec> = {
  habitRepeats: {
    label: '开头、结尾重复几次算多',
    description: '同一个开头或结尾出现这么多次，就提醒角色这一轮不用。填 0 关闭。',
    min: 0,
    max: HABIT_WINDOW,
    step: 1,
    precision: 0,
  },
  habitLongChars: {
    label: '发言偏长的字数',
    description: '字数的中位数超过它，就提醒角色闲聊说短些。填 0 关闭。',
    min: 0,
    max: 1000,
    step: 5,
    precision: 0,
  },
};

export function ProfileTab({
  profile,
  onChange,
  capabilities,
  onCapabilities,
  nameRef,
  isNameMissing,
}: {
  profile: Profile;
  onChange: (change: Partial<Profile>) => void;
  capabilities: Capabilities;
  onCapabilities: (change: Partial<Capabilities>) => void;
  nameRef: Ref<HTMLInputElement>;
  /** Saving was tried without a name. */
  isNameMissing: boolean;
}) {
  return (
    <div className="space-y-8">
      <Frame>
        <div className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="名称">
              <Input
                ref={nameRef}
                aria-label="名称"
                aria-invalid={isNameMissing}
                maxLength={120}
                value={profile.name}
                onChange={(e) => onChange({ name: e.target.value })}
                placeholder="角色名"
              />
              {isNameMissing && (
                <p role="alert" className="text-[12px] text-[var(--color-destructive-fg)]">
                  请填写名称
                </p>
              )}
            </Field>
            <Field label="别名" hint="大家还会怎么叫，用逗号分隔">
              <Input
                aria-label="别名"
                value={profile.aliases}
                onChange={(e) => onChange({ aliases: e.target.value })}
                placeholder="选填"
              />
            </Field>
          </div>

          <Field
            label="角色提示词"
            description="写清名字、性格、说话风格和边界。可以用变量：{{name}} 是名称，{{aliases}} 是别名，{{owner}} 是管理员的名字。"
          >
            <Textarea
              aria-label="角色提示词"
              rows={12}
              className="block field-sizing-content min-h-60"
              value={profile.systemPrompt}
              onChange={(e) => onChange({ systemPrompt: e.target.value })}
            />
          </Field>

          <Field label="背景资料" description="来历、外貌、喜好这类设定。">
            <Textarea
              aria-label="背景资料"
              rows={4}
              className="block field-sizing-content min-h-20"
              value={profile.background}
              onChange={(e) => onChange({ background: e.target.value })}
              placeholder="选填"
            />
          </Field>

          <Switch
            checked={capabilities.hideModelName}
            onChange={(hideModelName) => onCapabilities({ hideModelName })}
            label="隐藏模型名"
            help="打开后，系统提示里的模型名写成「未提供」。关闭时写明当前的模型。"
          />
        </div>
      </Frame>

      <SettingGroup
        title="说话习惯"
        description={`看角色最近 ${HABIT_WINDOW} 条发言，在附注里提醒。`}
      >
        <ParamRows
          keys={HABITS}
          source={{
            specs: HABIT_FIELDS,
            currentOf: (key) => capabilities[key],
            defaultOf: (key) => DEFAULT_PERSONA_CAPABILITIES[key],
            edits: {},
            onEdit: (next) => {
              for (const key of HABITS) {
                const value = next[key];
                if (value !== undefined) {
                  onCapabilities({ [key]: value ?? DEFAULT_PERSONA_CAPABILITIES[key] });
                }
              }
            },
          }}
        />
      </SettingGroup>
    </div>
  );
}
