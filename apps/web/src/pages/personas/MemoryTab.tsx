import type { PersonaRow } from '../../api/responses.js';
import { Frame, SettingGroup, SettingRow } from '../../components/ui/page.js';
import { Switch } from '../../components/ui/toggle.js';
import type { JudgmentKey } from './judgment-fields.js';
import { MoreSettings, ParamGrid, ParamRows } from './ParamRows.js';
import { otherDefault, type ParamSource } from './params.js';
import { FORGET_AFTER, MEMORY_FIELDS, type MemoryFieldKey } from './persona-memory.js';
import { ThresholdRow } from './ThresholdRow.js';

export function MemoryTab({
  enabled,
  onEnabled,
  source,
  judgment,
  persona,
}: {
  enabled: boolean;
  onEnabled: (enabled: boolean) => void;
  source: ParamSource<MemoryFieldKey>;
  /** 主动想起 is one of the judgment's thresholds. */
  judgment: ParamSource<JudgmentKey>;
  /** As it is saved; null for a new one. */
  persona: PersonaRow | null;
}) {
  return (
    <div className="space-y-8">
      <SettingGroup>
        <SettingRow
          compact
          label="记忆"
          description="关闭后不整理、不回忆，关闭期间的聊天以后也不会补记。"
        >
          <Switch ariaLabel="记忆" checked={enabled} onChange={onEnabled} />
        </SettingRow>
      </SettingGroup>

      {enabled && (
        <>
          <Frame
            title="多久没再提就忘（天）"
            description="又提到，或用回忆工具想起时重新算，而且会记得更久。置顶的不会忘。"
          >
            <ParamGrid label="多久没再提就忘（天）" source={source} keys={FORGET_AFTER} />
          </Frame>

          <SettingGroup title="记多少、想起多少">
            <ParamRows source={source} keys={['maxEntriesPerNotebook']} />
            <ThresholdRow source={judgment} name="recallThreshold" persona={persona} />
          </SettingGroup>

          <MoreSettings
            names={[MEMORY_FIELDS.extractDecisionGate.label]}
            startsOpen={otherDefault(source, 'extractDecisionGate') !== null}
          >
            <ParamRows source={source} keys={['extractDecisionGate']} />
          </MoreSettings>
        </>
      )}
    </div>
  );
}
