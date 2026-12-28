import type { VisionMode } from '@eku-pi/shared';
import type { SelectOption } from './ui/select.js';

/** 看图方式: how a model gets the pictures of a chat. */
export const VISION_OPTIONS: Array<SelectOption & { value: VisionMode }> = [
  { value: 'disabled', label: '仅文字描述', hint: '适合纯文本模型' },
  { value: 'on_demand', label: '按需看原图', hint: '需要细节时再传原图' },
  { value: 'auto_current_turn', label: '本轮附原图', hint: '只在本轮附带，之后清除' },
];

export function visionLabel(mode: VisionMode): string | undefined {
  return VISION_OPTIONS.find((o) => o.value === mode)?.label;
}
