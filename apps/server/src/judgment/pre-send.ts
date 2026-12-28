import type { EntityRow } from '../db/entities.js';
import type { PreSendCheck, PreSendPort } from '../tools/send-message.js';
import type { JudgmentEngine } from './engine.js';

/**
 * send_message's pre-send port: the engine's pre_send stage. The tool decides which questions
 * apply and fails open; the engine asks, logs and returns the verdict.
 */
export class PreSendJudge implements PreSendPort {
  constructor(private readonly engine: JudgmentEngine) {}

  isConfigured(entity: EntityRow): boolean {
    return this.engine.isConfigured(entity);
  }

  readonly check: PreSendCheck = (input, signal) => this.engine.preSend(input, signal);
}
