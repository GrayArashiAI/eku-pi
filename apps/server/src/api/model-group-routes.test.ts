import { describe, expect, it } from 'vitest';
import { modelRolePositions } from '../db/schema.js';
import { loadRoleChain } from '../providers/role-chain.js';
import { loggedIn } from '../test-harness/api-fixture.js';

describe('model groups', () => {
  it('takes a temperature for the chat model only, from 0 to 2', async () => {
    const h = await loggedIn();
    const create = async (roles: unknown) =>
      (await h.request('/api/model-groups', 'POST', { name: '组合', roles })).status;
    const step = { providerId: 'prvA', modelId: 'm1' };
    expect(await create({ main: [{ ...step, temperature: 1.05 }] })).toBe(201);
    expect(await create({ main: [{ ...step, temperature: 2.1 }] })).toBe(400);
    expect(await create({ memory_extract: [{ ...step, temperature: 1 }] })).toBe(400);
  });

  it('keeps the mode of each role, says where a rotating one is, and starts it over on a save', async () => {
    const h = await loggedIn();
    const steps = ['prvA', 'prvB'].map((providerId) => ({ providerId, modelId: 'm1' }));
    const { id } = (
      await h.json<{ id: string }>('/api/model-groups', 'POST', {
        name: '组合',
        roles: { main: steps, decision: steps },
        roleModes: { decision: 'rotate' },
      })
    ).body;
    const read = async () =>
      (
        await h.json<{ modelGroups: Array<Record<string, unknown>> }>('/api/model-groups')
      ).body.modelGroups.find((g) => g.id === id);
    const fail = (role: 'main' | 'decision') => {
      const { steps: ordered, rotation } = loadRoleChain(h.handle, h.clock, id, role);
      const [first] = ordered;
      if (!first || !rotation) throw new Error(`${role} does not rotate`);
      rotation.failed(first);
    };
    expect(await read()).toMatchObject({
      roleModes: { decision: 'rotate' },
      currentSteps: { decision: 0 },
    });
    fail('decision');
    expect((await read())?.currentSteps).toEqual({ decision: 1 });

    const patch = async (body: unknown) =>
      (await h.request(`/api/model-groups/${id}`, 'PATCH', body)).status;
    expect(await patch({ name: '改名' })).toBe(200);
    expect(await read()).toMatchObject({ name: '改名', currentSteps: { decision: 1 } });
    expect(await patch({ roleModes: { main: 'rotate', decision: 'rotate' } })).toBe(200);
    expect((await read())?.currentSteps).toEqual({ main: 0, decision: 0 });
    expect(await patch({ roleModes: { main: 'random' } })).toBe(400);

    const [first] = steps;
    expect(await patch({ roles: { main: [first] }, roleModes: { main: 'fallback' } })).toBe(200);
    expect(await read()).toMatchObject({
      roles: { main: [first], decision: steps },
      roleModes: { main: 'fallback', decision: 'rotate' },
    });

    // Two at once, as from the page and an agent.
    await Promise.all([
      patch({ roles: { main: steps } }),
      patch({ roles: { decision: [first] }, roleModes: { decision: 'fallback' } }),
    ]);
    expect(await read()).toMatchObject({ roles: { main: steps, decision: [first] } });
    expect(await patch({ roleModes: { main: 'rotate' } })).toBe(200);

    fail('main');
    expect((await h.request(`/api/model-groups/${id}`, 'DELETE')).status).toBe(200);
    expect(h.handle.db.select().from(modelRolePositions).all()).toEqual([]);
  });
});
