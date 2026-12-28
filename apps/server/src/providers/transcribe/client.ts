import type { AppSettingsService } from '../../settings/app-settings.js';
import type { ToolTimeSlot } from '../../util/tool-budget.js';
import type { RoleScope, RoleStepRunner } from '../role-steps.js';
import type { TranscribeRequest, TranscribeTransport } from './types.js';

export interface TranscribeClient {
  /** At least one usable transcribe step. Reads the DB, no network. */
  isAvailable(modelGroupId: string): boolean;
  /** Throws RoleUnavailableError / RoleStepsFailedError; a halted turn rejects with its reason. */
  transcribe(scope: RoleScope, req: TranscribeRequest, time: ToolTimeSlot): Promise<string>;
}

/**
 * Transcription on the transcribe steps of the entity's model group. A step that hangs on one
 * recording usually hangs on the next as well, so a timeout ends the call instead of trying
 * the next step with another full timeout.
 */
export class ModelGroupTranscribeClient implements TranscribeClient {
  constructor(
    private readonly opts: {
      runner: RoleStepRunner<TranscribeTransport>;
      settings: AppSettingsService;
    },
  ) {}

  isAvailable(modelGroupId: string): boolean {
    return this.opts.runner.usable(modelGroupId).length > 0;
  }

  transcribe(scope: RoleScope, req: TranscribeRequest, time: ToolTimeSlot): Promise<string> {
    return this.opts.runner.run(
      scope,
      {
        signal: time.signal,
        timeoutMs: this.opts.settings.get().bilibili.transcribeTimeoutSec * 1000,
        deadline: time.deadline,
        stopOnTimeout: true,
      },
      (transport, step, signal) => transport.transcribe(req, step, signal),
    );
  }
}
