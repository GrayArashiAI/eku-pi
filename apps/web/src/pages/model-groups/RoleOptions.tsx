import type { ModelGroupOptions, ModelRole } from '@eku-pi/shared';
import type { ReactNode } from 'react';
import { Select, type SelectOption } from '../../components/ui/select.js';
import { HelpTip } from '../../components/ui/tip.js';
import { Checkbox } from '../../components/ui/toggle.js';
import { THINKING_LEVELS } from './roles.js';

const NO_FLOOR = 'none';

const LOOKUP_FLOOR_OPTIONS: SelectOption[] = [
  { value: NO_FLOOR, label: '不限制' },
  ...THINKING_LEVELS.map((level) => ({ value: level, label: level })),
];

const JUDGMENT_IMAGE_OPTIONS: SelectOption[] = [
  { value: 'text_description', label: '仅文字描述' },
  { value: 'raw_image', label: '看原图' },
];

/** One setting of a role under its models. */
function RoleOption({
  label,
  help,
  children,
}: {
  label: string;
  help: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      <span className="inline-flex items-center gap-1 min-w-[10.5rem] text-[13px] text-[var(--color-graphite)]">
        {label}
        <HelpTip content={help} />
      </span>
      {children}
    </div>
  );
}

/** The settings that hold for a role whichever of its models answers. */
export function RoleOptions({
  role,
  options,
  onChange,
}: {
  role: ModelRole;
  options: ModelGroupOptions;
  onChange: (change: Partial<ModelGroupOptions>) => void;
}) {
  if (role === 'main') {
    return (
      <>
        <RoleOption
          label="让判断模型选思考深度"
          help="回复前让判断模型从选中的几档里挑这一轮用的，至少选两档才会问。"
        >
          <fieldset
            aria-label="让判断模型选思考深度"
            className="flex flex-wrap gap-x-4 gap-y-2 m-0 p-0"
          >
            {THINKING_LEVELS.map((level) => (
              <Checkbox
                key={level}
                label={level}
                checked={options.thinkingChoiceLevels.includes(level)}
                onChange={(on) =>
                  onChange({
                    thinkingChoiceLevels: THINKING_LEVELS.filter((v) =>
                      v === level ? on : options.thinkingChoiceLevels.includes(v),
                    ),
                  })
                }
              />
            ))}
          </fieldset>
        </RoleOption>
        <RoleOption
          label="查资料时思考至少"
          help="判断提醒角色先查资料的那一轮，思考深度至少到这一档。"
        >
          <div className="w-28">
            <Select
              size="sm"
              ariaLabel="查资料时思考至少"
              value={options.lookupThinkingFloor ?? NO_FLOOR}
              options={LOOKUP_FLOOR_OPTIONS}
              onChange={(v) =>
                onChange({
                  lookupThinkingFloor:
                    v === NO_FLOOR ? null : (v as ModelGroupOptions['lookupThinkingFloor']),
                })
              }
            />
          </div>
        </RoleOption>
      </>
    );
  }
  if (role === 'decision') {
    return (
      <RoleOption
        label="判断时看图"
        help="判断要不要回复时，群里的图片用文字描述代替，还是把原图传给判断模型。"
      >
        <div className="w-28">
          <Select
            size="sm"
            ariaLabel="判断时看图"
            value={options.judgmentImageMode}
            options={JUDGMENT_IMAGE_OPTIONS}
            onChange={(v) =>
              onChange({ judgmentImageMode: v as ModelGroupOptions['judgmentImageMode'] })
            }
          />
        </div>
      </RoleOption>
    );
  }
  return null;
}
