import crypto from 'node:crypto';
import type { ModelFallbackMode, ModelFallbackStep } from '@eku-pi/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { modelGroups, providers } from '../db/schema.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { KeyPool } from './key-pool.js';
import {
  currentStepIndex,
  loadRoleChain,
  readRoleSteps,
  resetRolePositions,
} from './role-chain.js';

const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

const A: ModelFallbackStep = { providerId: 'A', modelId: 'm' };
const B: ModelFallbackStep = { providerId: 'B', modelId: 'm' };
const C: ModelFallbackStep = { providerId: 'C', modelId: 'm' };
const PAST_COOLDOWNS_MS = 3_600_000;

function setup(mode: ModelFallbackMode, steps: ModelFallbackStep[] = [A, B, C]) {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock();
  const now = clock.now();
  for (const id of ['A', 'B', 'C']) {
    handle.db
      .insert(providers)
      .values({ id, name: id, kind: 'openai_compat', createdAt: now, updatedAt: now })
      .run();
  }
  handle.db
    .insert(modelGroups)
    .values({
      id: 'mg',
      name: 'g',
      rolesJson: JSON.stringify({ decision: steps }),
      roleModesJson: JSON.stringify({ decision: mode }),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const newPool = () => new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock);
  const state = { pool: newPool() };
  const down = new Set<string>();
  const chain = () => loadRoleChain(handle, clock, 'mg', 'decision');
  /** The providers one call tried, in order; the last one answered unless every step is down. */
  const call = async (): Promise<string> => {
    const tried: string[] = [];
    const { steps: ordered, rotation } = chain();
    await state.pool
      .executeWithFallback({ role: 'decision', steps: ordered, rotation }, async (s) => {
        tried.push(s.provider.id);
        if (down.has(s.provider.id)) throw Object.assign(new Error('down'), { status: 503 });
        return { value: null };
      })
      .catch((err: unknown) => {
        if (tried.length < steps.length) throw err;
      });
    return tried.join('');
  };
  return {
    handle,
    down,
    chain,
    call,
    cooldownsEnd: () => clock.advanceBy(PAST_COOLDOWNS_MS),
    /** A new process: cooldowns are gone, the database stays. */
    restart: () => {
      state.pool = newPool();
    },
    pool: () => state.pool,
    current: () => currentStepIndex(handle, readRoleSteps(handle, 'mg', 'decision')),
    saveSteps: (next: ModelFallbackStep[]) =>
      handle.db
        .update(modelGroups)
        .set({ rolesJson: JSON.stringify({ decision: next }) })
        .run(),
  };
}

describe('role chain', () => {
  it('goes back to the first step after its cooldown in fallback mode', async () => {
    const h = setup('fallback');
    h.down.add('A');
    expect(await h.call()).toBe('AB');
    expect(await h.call()).toBe('B');
    h.down.clear();
    await h.cooldownsEnd();
    expect(await h.call()).toBe('A');
    expect(h.current()).toBe(0);
  });

  it('stays on the step that took over in rotate mode, until that one fails too', async () => {
    const h = setup('rotate');
    h.down.add('A');
    expect(await h.call()).toBe('AB');
    h.down.clear();
    await h.cooldownsEnd();
    expect(await h.call()).toBe('B');
    h.restart();
    expect(await h.call()).toBe('B');

    h.down.add('B').add('C');
    expect(await h.call()).toBe('BCA');
    h.down.clear();
    await h.cooldownsEnd();
    expect(await h.call()).toBe('A');
  });

  it('comes back to the step it began on when every step fails', async () => {
    const h = setup('rotate', [A, B]);
    h.down.add('A').add('B');
    expect(await h.call()).toBe('AB');
    expect(h.current()).toBe(0);
    h.down.delete('B');
    await h.cooldownsEnd();
    expect(await h.call()).toBe('AB');
    expect(h.current()).toBe(1);
  });

  it('stays on the step that answered for one that was cooling down', async () => {
    const h = setup('rotate');
    // Another role's failure on the same service.
    h.pool().markFailure('A', { category: 'transient', message: 'down' });
    expect(await h.call()).toBe('B');
    await h.cooldownsEnd();
    expect(await h.call()).toBe('B');
  });

  it('is not moved back by a call that began on the failed step and still answered', () => {
    const h = setup('rotate');
    const [slow, fast] = [h.chain(), h.chain()];
    const firstOf = (chain: typeof slow) => {
      const [first] = chain.steps;
      if (!first || !chain.rotation) throw new Error('not a rotating chain');
      return { first, rotation: chain.rotation };
    };
    const { first, rotation } = firstOf(fast);
    rotation.failed(first);
    firstOf(slow).rotation.answered(firstOf(slow).first);
    expect(h.current()).toBe(1);
    // A second failure of the step the role already left does not skip the next one.
    firstOf(slow).rotation.failed(firstOf(slow).first);
    expect(h.current()).toBe(1);
  });

  it('keeps its step when the list is reordered and starts over when that step is gone', async () => {
    const h = setup('rotate');
    h.down.add('A');
    await h.call();
    h.saveSteps([C, A, B]);
    expect(h.chain().steps).toEqual([B, C, A]);
    h.saveSteps([C, A, { ...B, thinkingLevel: 'low' }]);
    expect(h.current()).toBe(0);
    h.saveSteps([C, A, B]);
    resetRolePositions(h.handle, 'mg');
    expect(h.chain().steps).toEqual([C, A, B]);
  });

  it('has nothing to rotate with a single step', () => {
    expect(setup('rotate', [A]).chain()).toEqual({ steps: [A], rotation: null });
  });
});
