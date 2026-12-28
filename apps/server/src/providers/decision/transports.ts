import type { FetchLike } from '../../util/fetch.js';
import { GeminiDecisionTransport } from './gemini-transport.js';
import { OpenaiDecisionTransport } from './openai-transport.js';
import type { DecisionTransport } from './types.js';
import { TypesafeDecisionTransport } from './typesafe-transport.js';

/** Every way a decision step can be asked. */
export function decisionTransports(opts: { fetch: FetchLike }): DecisionTransport[] {
  return [
    new GeminiDecisionTransport(opts),
    new OpenaiDecisionTransport(opts),
    new TypesafeDecisionTransport(opts),
  ];
}
