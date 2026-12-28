import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { newId } from '../db/ids.js';
import { type EntityViewKey, MessageRepository } from '../db/messages.js';
import { accounts, entities, groups, memorySpans, modelGroups, personas } from '../db/schema.js';
import type { ConversationScope } from '../pi/hooks.js';
import { memoryServiceFor } from '../test-harness/memory-seed.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { MemoryRepository } from './repository.js';
import type { MemoryService } from './service.js';

let handle: DatabaseHandle;
let clock: VirtualClock;
let repo: MemoryRepository;
let service: MemoryService;
let requests: MockInstance<MemoryService['requestRun']>;
let view: EntityViewKey;
let entityId: string;

beforeEach(() => {
  handle = openDatabase(':memory:');
  clock = new VirtualClock();
  repo = new MemoryRepository(handle);
  service = memoryServiceFor({ handle, clock, repo });
  requests = vi.spyOn(service, 'requestRun');
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: clock.now(),
      updatedAt: clock.now(),
    })
    .run();
  const groupId = newId('grp');
  handle.db
    .insert(groups)
    .values({ id: groupId, createdAt: clock.now(), updatedAt: clock.now() })
    .run();
  view = { groupId, accountId };
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'g', createdAt: clock.now(), updatedAt: clock.now() })
    .run();
  // The entity keeps a persona of its own: the scopes below name the personas under test.
  entityId = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id: entityId,
      accountId,
      groupId,
      personaId: addPersona(),
      modelGroupId,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    })
    .run();
});

afterEach(async () => {
  await service.stop();
  handle.close();
});

function addPersona(memoryEnabled = true): string {
  const id = newId('per');
  handle.db
    .insert(personas)
    .values({
      id,
      name: 'p',
      capabilitiesJson: JSON.stringify({ memoryEnabled }),
      createdAt: clock.now(),
      updatedAt: clock.now(),
    })
    .run();
  return id;
}

function addRows(n: number): void {
  const messages = new MessageRepository(handle);
  for (let i = 0; i < n; i++) {
    messages.insertMessage(
      {
        id: newId('msg'),
        groupId: view.groupId,
        accountId: view.accountId,
        platformMsgId: newId('p'),
        msgIdx: newId('idx'),
        direction: 'in',
        rawContent: '一句',
        normalizedContent: '一句',
        createdAt: clock.now(),
      },
      [],
    );
  }
}

function scope(personaId: string): ConversationScope {
  return { entityId, groupId: view.groupId, accountId: view.accountId, personaId };
}

function positions(personaId: string) {
  return repo
    .listLogs({ key: { groupId: view.groupId, personaId }, limit: 50 })
    .items.map((l) => ({ entityId: l.entityId, detail: l.detail }));
}

describe('MemoryService.extract', () => {
  it("raises the open span's release, logs the position and asks for a run", () => {
    const persona = addPersona();
    addRows(5);
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 5 });
    const span = repo.getOpenSpan(view);
    expect(span).toMatchObject({
      personaId: persona,
      startAfterSeq: 0,
      extractedToSeq: 0,
      releaseToSeq: 5,
    });
    expect(positions(persona)).toEqual([
      {
        entityId,
        detail: {
          action: 'position',
          spanId: span?.id,
          accountId: view.accountId,
          reason: 'reset',
          leftToSeq: 5,
          releaseToSeq: 5,
        },
      },
    ]);
    expect(requests.mock.calls).toEqual([[{ groupId: view.groupId, personaId: persona }]]);

    // A position at or below the release changes nothing.
    service.extract({ scope: scope(persona), reason: 'compaction', leftToSeq: 3 });
    expect(positions(persona)).toHaveLength(1);
    expect(requests).toHaveBeenCalledTimes(1);
  });

  it("releases the view's open span even when the scope names another persona", () => {
    const old = addPersona();
    const next = addPersona();
    addRows(4);
    repo.ensureOpenSpan(view, old, clock.now());
    service.extract({ scope: scope(next), reason: 'reset', leftToSeq: 4 });
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: old, releaseToSeq: 4 });
    expect(positions(old)).toHaveLength(1);
    expect(positions(next)).toEqual([]);
    expect(requests.mock.calls).toEqual([[{ groupId: view.groupId, personaId: old }]]);
  });

  it('leaves the rows of a persona with memory off, or of a deleted one, to nobody', () => {
    const off = addPersona(false);
    addRows(3);
    service.extract({ scope: scope(off), reason: 'reset', leftToSeq: 3 });
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, releaseToSeq: 0 });
    expect(positions(off)).toEqual([]);
    service.sessionStarting(scope(addPersona()));

    const gone = repo.getOpenSpan(view)?.personaId ?? '';
    handle.db.delete(personas).where(eq(personas.id, gone)).run();
    expect(repo.getOpenSpan(view)?.personaId).toBeNull();
    service.extract({ scope: scope(addPersona()), reason: 'reset', leftToSeq: 3 });
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, releaseToSeq: 3 });
    expect(positions(gone)).toEqual([]);
    expect(requests).not.toHaveBeenCalled();
  });

  it('keeps the release back when its log cannot be written, so the next report logs it', () => {
    const persona = addPersona();
    addRows(6);
    const span = repo.ensureOpenSpan(view, persona, clock.now());
    vi.spyOn(repo, 'insertLog').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(() => service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 6 })).toThrow(
      'disk full',
    );
    expect(repo.getSpan(span.id)).toMatchObject({ releaseToSeq: 0 });
    expect(requests).not.toHaveBeenCalled();

    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 6 });
    expect(repo.getSpan(span.id)).toMatchObject({ releaseToSeq: 6 });
    expect(positions(persona).map((p) => p.detail)).toEqual([
      expect.objectContaining({ reason: 'reset', leftToSeq: 6, releaseToSeq: 6 }),
    ]);
    expect(requests).toHaveBeenCalledTimes(1);
  });

  it('refuses a position that is not a seq', () => {
    const persona = addPersona();
    expect(() =>
      service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: -1 }),
    ).toThrow('toSeq must be a non-negative integer');
    expect(() =>
      service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 1.5 }),
    ).toThrow('toSeq must be a non-negative integer');
  });
});

describe('MemoryService.memorySwitched', () => {
  function setMemory(persona: string, memoryEnabled: boolean): void {
    handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ memoryEnabled }) })
      .where(eq(personas.id, persona))
      .run();
  }
  /** What the owner's switch does: the row first, then the service. */
  function switchMemory(persona: string, memoryEnabled: boolean): void {
    setMemory(persona, memoryEnabled);
    service.memorySwitched(persona, memoryEnabled);
  }
  function setEntityPersona(personaId: string): void {
    handle.db.update(entities).set({ personaId }).where(eq(entities.id, entityId)).run();
  }
  const spans = (persona: string) =>
    repo
      .listSpans({ groupId: view.groupId, personaId: persona })
      .map((s) => [s.startAfterSeq, s.extractedToSeq, s.releaseToSeq, s.endSeq]);

  it('keeps what was said before for later and never reads what was said while it was off', () => {
    const persona = addPersona();
    setEntityPersona(persona);
    addRows(5);
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 2 });
    switchMemory(persona, false);
    expect(spans(persona)).toEqual([[0, 0, 5, 5]]);
    expect(positions(persona).map((p) => p.detail)).toContainEqual(
      expect.objectContaining({ reason: 'memory_off', leftToSeq: 5 }),
    );

    addRows(4);
    service.sessionStarting(scope(persona));
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 9 });
    expect(spans(persona)).toEqual([[0, 0, 5, 5]]);
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, startAfterSeq: 5 });
    requests.mockClear();
    switchMemory(persona, true);
    expect(spans(persona)).toEqual([
      [0, 0, 5, 5],
      [9, 9, 9, null],
    ]);

    // A context that still holds rows from while it was off releases only the later ones.
    addRows(1);
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 8 });
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 10 });
    expect(spans(persona).at(-1)).toEqual([9, 9, 10, null]);
  });

  it('leaves no gap when nothing was said in between', () => {
    const persona = addPersona();
    setEntityPersona(persona);
    addRows(3);
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 1 });
    switchMemory(persona, false);
    switchMemory(persona, true);
    expect(spans(persona)).toEqual([
      [0, 0, 3, 3],
      [3, 3, 3, null],
    ]);
  });

  it('reads nothing of a chat first connected while her memory was off, only what follows', () => {
    const persona = addPersona(false);
    setEntityPersona(persona);
    addRows(3);
    switchMemory(persona, true);
    expect(spans(persona)).toEqual([[3, 3, 3, null]]);
  });

  it('keeps what was said before she ever answered the chat', () => {
    const persona = addPersona();
    setEntityPersona(persona);
    addRows(3);
    switchMemory(persona, false);
    expect(spans(persona)).toEqual([[0, 0, 3, 3]]);
  });

  it('gives a chat without messages back to her, so its first ones are read', () => {
    const persona = addPersona();
    setEntityPersona(persona);
    service.sessionStarting(scope(persona));
    switchMemory(persona, false);
    switchMemory(persona, true);
    addRows(2);
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 2 });
    expect(repo.getOpenSpan(view)).toMatchObject({
      personaId: persona,
      startAfterSeq: 0,
      releaseToSeq: 2,
    });
  });

  it('ends the reading of the persona before her when hers goes off before her first session', () => {
    const old = addPersona();
    const persona = addPersona();
    addRows(2);
    service.sessionStarting(scope(old));
    setEntityPersona(persona);
    service.personaAssigned(entityId);
    switchMemory(persona, false);
    addRows(2);
    service.sessionStarting(scope(persona));
    expect(spans(old)).toEqual([[0, 0, 2, 2]]);
    expect(positions(old).map((p) => p.detail)).toEqual([
      expect.objectContaining({ reason: 'persona_change', leftToSeq: 2 }),
    ]);
    expect(requests.mock.calls).toEqual([[{ groupId: view.groupId, personaId: old }]]);
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, startAfterSeq: 2 });
  });

  it("lets the chat's new persona read on when the memory of the one before goes off", () => {
    const old = addPersona();
    const persona = addPersona();
    addRows(2);
    service.sessionStarting(scope(old));
    setEntityPersona(persona);
    service.personaAssigned(entityId);
    switchMemory(old, false);
    addRows(3);
    expect(spans(old)).toEqual([[0, 0, 2, 2]]);
    service.sessionStarting(scope(persona));
    expect(spans(persona)).toEqual([[2, 2, 2, null]]);
  });

  it('never reads what was said while it was off when the chat had another persona meanwhile', () => {
    const persona = addPersona();
    const other = addPersona();
    setEntityPersona(persona);
    addRows(2);
    service.sessionStarting(scope(persona));
    switchMemory(persona, false);
    addRows(3);
    setEntityPersona(other);
    service.sessionStarting(scope(other));
    addRows(1);
    switchMemory(persona, true);
    // The chat is the other persona's now.
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: other, startAfterSeq: 5 });
    expect(spans(persona)).toEqual([[0, 0, 2, 2]]);
  });

  it('brings spans that do not match the switches in line on start', () => {
    // How a version that kept the span of a persona with memory off left it.
    const persona = addPersona();
    setEntityPersona(persona);
    addRows(4);
    service.extract({ scope: scope(persona), reason: 'reset', leftToSeq: 2 });
    setMemory(persona, false);
    service.start();
    expect(spans(persona)).toEqual([[0, 0, 2, 2]]);
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, startAfterSeq: 2 });
  });

  it('reads on from the start when her memory is on but nobody reads her chat', () => {
    const persona = addPersona(false);
    setEntityPersona(persona);
    addRows(4);
    service.sessionStarting(scope(persona));
    setMemory(persona, true);
    service.start();
    expect(spans(persona)).toEqual([[4, 4, 4, null]]);
  });

  it('leaves a chat to nobody on start when its persona by now has memory off', () => {
    const old = addPersona();
    const next = addPersona(false);
    addRows(3);
    service.extract({ scope: scope(old), reason: 'reset', leftToSeq: 1 });
    setEntityPersona(next);
    service.start();
    expect(spans(old)).toEqual([[0, 0, 1, 1]]);
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, startAfterSeq: 1 });
  });

  it('gives back a chat without messages whose span a group merge moved up', () => {
    const persona = addPersona(false);
    setEntityPersona(persona);
    service.personaAssigned(entityId);
    handle.db
      .update(memorySpans)
      .set({ startAfterSeq: 5, extractedToSeq: 5, releaseToSeq: 5 })
      .run();
    switchMemory(persona, true);
    expect(spans(persona)).toEqual([[5, 5, 5, null]]);
  });

  it('starts, and reports the chat, when a reader cannot be brought in line', () => {
    const persona = addPersona(false);
    setEntityPersona(persona);
    service.personaAssigned(entityId);
    setMemory(persona, true);
    vi.spyOn(repo, 'switchPersona').mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });
    service.start();
    expect(new AlertRepository(handle).list().map((a) => a.code)).toEqual([
      'MEMORY_POSITION_FAILED',
    ]);
  });

  it('counts the backlog of a view anew after its group was held for a move', async () => {
    const persona = addPersona();
    setEntityPersona(persona);
    const entity = new EntityRepository(handle).get(entityId);
    if (!entity) throw new Error('no entity');
    addRows(1);
    service.noteInbound(entity, 1);
    // An account switch replaces the spans of the view.
    await service.quiesceGroup(view.groupId, async () => {
      handle.db.delete(memorySpans).run();
    });
    addRows(1);
    service.noteInbound(entity, 2);
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: persona, startAfterSeq: 0 });
  });

  describe('personaAssigned', () => {
    it('ends the reading at once when the new persona has memory off', () => {
      const old = addPersona();
      const next = addPersona(false);
      addRows(2);
      service.sessionStarting(scope(old));
      setEntityPersona(next);
      service.personaAssigned(entityId);
      addRows(3);
      expect(spans(old)).toEqual([[0, 0, 2, 2]]);
      expect(repo.getOpenSpan(view)).toMatchObject({ personaId: null, startAfterSeq: 2 });
      // What was said before the change is extracted.
      expect(requests.mock.calls).toEqual([[{ groupId: view.groupId, personaId: old }]]);

      // The old persona comes back and reads only what follows.
      setEntityPersona(old);
      service.personaAssigned(entityId);
      expect(spans(old)).toEqual([
        [0, 0, 2, 2],
        [5, 5, 5, null],
      ]);
    });

    it('leaves a new chat to nobody when the persona has memory off', () => {
      const persona = addPersona(false);
      setEntityPersona(persona);
      service.personaAssigned(entityId);
      addRows(3);
      switchMemory(persona, true);
      addRows(1);
      expect(spans(persona)).toEqual([[3, 3, 3, null]]);
    });

    it('changes nothing before the first session of a persona with memory on', () => {
      const old = addPersona();
      const next = addPersona();
      setEntityPersona(next);
      service.personaAssigned(entityId);
      expect(repo.getOpenSpan(view)).toBeUndefined();
      addRows(2);
      service.sessionStarting(scope(old));
      service.personaAssigned(entityId);
      expect(repo.getOpenSpan(view)).toMatchObject({ personaId: old });
    });
  });
});

describe('MemoryService.sessionStarting', () => {
  it('gives a view without spans its first span from 0', () => {
    const persona = addPersona();
    addRows(3);
    service.sessionStarting(scope(persona));
    expect(repo.getOpenSpan(view)).toMatchObject({
      personaId: persona,
      startAfterSeq: 0,
      releaseToSeq: 0,
    });
    expect(positions(persona)).toEqual([]);
    expect(requests).not.toHaveBeenCalled();
  });

  it("closes another persona's span at the view's newest row and opens the new one there", () => {
    const old = addPersona();
    const next = addPersona();
    addRows(2);
    service.sessionStarting(scope(old));
    addRows(3);
    const oldSpan = repo.getOpenSpan(view);
    service.sessionStarting(scope(next));
    expect(repo.getSpan(oldSpan?.id ?? '')).toMatchObject({ endSeq: 5, releaseToSeq: 5 });
    expect(repo.getOpenSpan(view)).toMatchObject({
      personaId: next,
      startAfterSeq: 5,
      extractedToSeq: 5,
      releaseToSeq: 5,
    });
    expect(positions(old)).toEqual([
      {
        entityId,
        detail: {
          action: 'position',
          spanId: oldSpan?.id,
          accountId: view.accountId,
          reason: 'persona_change',
          leftToSeq: 5,
          releaseToSeq: 5,
        },
      },
    ]);
    expect(requests.mock.calls).toEqual([[{ groupId: view.groupId, personaId: old }]]);

    // The same persona again changes nothing.
    service.sessionStarting(scope(next));
    expect(repo.listSpans({ groupId: view.groupId, personaId: next })).toHaveLength(1);
    expect(requests).toHaveBeenCalledTimes(1);
  });

  it('keeps the old span open when the switch cannot be logged, so the next session switches', () => {
    const old = addPersona();
    const next = addPersona();
    addRows(2);
    service.sessionStarting(scope(old));
    const oldSpan = repo.getOpenSpan(view);
    vi.spyOn(repo, 'insertLog').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(() => service.sessionStarting(scope(next))).toThrow('disk full');
    expect(repo.getOpenSpan(view)).toEqual(oldSpan);
    expect(requests).not.toHaveBeenCalled();

    service.sessionStarting(scope(next));
    expect(repo.getSpan(oldSpan?.id ?? '')).toMatchObject({ endSeq: 2, releaseToSeq: 2 });
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: next, startAfterSeq: 2 });
    expect(positions(old).map((p) => p.detail)).toEqual([
      expect.objectContaining({ reason: 'persona_change', leftToSeq: 2 }),
    ]);
    expect(requests.mock.calls).toEqual([[{ groupId: view.groupId, personaId: old }]]);
  });

  it('leaves what a persona with memory off heard to nobody', () => {
    const old = addPersona(false);
    const next = addPersona();
    addRows(1);
    service.sessionStarting(scope(old));
    service.sessionStarting(scope(next));
    expect(repo.listSpans({ groupId: view.groupId, personaId: old })).toEqual([]);
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: next, startAfterSeq: 1 });
    expect(requests).not.toHaveBeenCalled();
  });

  it('closes the span of a deleted persona without a book to log in', () => {
    const old = addPersona();
    const next = addPersona();
    addRows(2);
    service.sessionStarting(scope(old));
    handle.db.delete(personas).where(eq(personas.id, old)).run();
    service.sessionStarting(scope(next));
    expect(repo.getOpenSpan(view)).toMatchObject({ personaId: next, startAfterSeq: 2 });
    expect(requests).not.toHaveBeenCalled();
  });
});
