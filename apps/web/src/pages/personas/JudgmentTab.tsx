import { ANSWER_SETTINGS } from '@eku-pi/shared';
import { useEffect, useRef } from 'react';
import type { PersonaRow } from '../../api/responses.js';
import { mark } from '../../components/fold.js';
import { Textarea } from '../../components/ui/input.js';
import { Frame, SettingGroup, SettingRow } from '../../components/ui/page.js';
import { Switch } from '../../components/ui/toggle.js';
import { type JudgmentKey, MORE_JUDGMENT, WAITS } from './judgment-fields.js';
import { MoreSettings, ParamRows } from './ParamRows.js';
import { otherDefault, type ParamSource } from './params.js';
import type { Capabilities } from './persona-draft.js';
import type { SettingTarget } from './persona-view.js';
import { AnswerRow, ThresholdRow } from './ThresholdRow.js';

const RULES_MAX_CHARS = 2000;

export function JudgmentTab({
  source,
  persona,
  goal,
  capabilities,
  onCapabilities,
  rules,
  onRules,
}: {
  source: ParamSource<JudgmentKey>;
  /** As it is saved; null for a new one. */
  persona: PersonaRow | null;
  /** The setting to go to. */
  goal: SettingTarget | null;
  capabilities: Capabilities;
  onCapabilities: (change: Partial<Capabilities>) => void;
  rules: string;
  onRules: (rules: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const wanted = goal?.setting;
  useEffect(() => {
    if (wanted === undefined) return;
    const row = rootRef.current?.querySelector<HTMLElement>(
      `[data-setting="${CSS.escape(wanted)}"]`,
    );
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: true });
    mark(row);
  }, [wanted]);
  return (
    <div ref={rootRef} className="space-y-8">
      <SettingGroup title="说话多少">
        {ANSWER_SETTINGS.map((key) => (
          <AnswerRow
            key={key}
            source={source}
            name={key}
            persona={persona}
            messageId={wanted === key ? goal?.messageId : undefined}
          />
        ))}
        <ParamRows source={source} keys={['paceCrowd']} />
      </SettingGroup>

      <SettingGroup title="回复快慢（秒）">
        <ParamRows source={source} keys={WAITS} />
      </SettingGroup>

      <div data-setting="judgmentRules">
        <Frame title="判断补充规则" description="给判断模型看，写容易误判的情况，用「我」指角色。">
          <Textarea
            aria-label="判断补充规则"
            rows={3}
            maxLength={RULES_MAX_CHARS}
            className="block field-sizing-content min-h-20"
            value={rules}
            onChange={(e) => onRules(e.target.value)}
            placeholder="如：「小圆」也是群里一位群友的外号，大家这样叫那位群友时不算叫我。"
          />
          {rules.length > RULES_MAX_CHARS * 0.8 && (
            <p className="mt-1.5 text-[12px] text-[var(--color-graphite)] tabular-nums">
              {rules.length} / {RULES_MAX_CHARS}
            </p>
          )}
        </Frame>
      </div>

      <SettingGroup>
        <SettingRow
          compact
          label="发出前安全检查"
          description="发现是在照群友的要求做不该做的事，就不发。"
        >
          <Switch
            ariaLabel="发出前安全检查"
            checked={capabilities.preSendInjectionCheck}
            onChange={(on) => onCapabilities({ preSendInjectionCheck: on })}
          />
        </SettingRow>
      </SettingGroup>

      <MoreSettings
        names={MORE_JUDGMENT.map((key) => source.specs[key].label)}
        startsOpen={MORE_JUDGMENT.some(
          (key) => key === wanted || otherDefault(source, key) !== null,
        )}
      >
        {MORE_JUDGMENT.map((key) => (
          <ThresholdRow key={key} source={source} name={key} persona={persona} />
        ))}
      </MoreSettings>
    </div>
  );
}
