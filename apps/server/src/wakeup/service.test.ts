import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { accounts, entities, modelGroups, personas } from '../db/schema.js';
import type { WakeupRow } from '../db/wakeups.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  WakeupError,
  type WakeupErrorCode,
  WakeupService,
  type WakeupTurn,
  type WakeupWhen,
  wakeupErrorText,
} from './service.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// 12:00 in Tokyo.
const START = Date.parse('2026-12-20T03:00:00Z');
const OPERATOR_TURN: WakeupTurn = { triggeredByNonOperator: false };
const STRANGER_TURN: WakeupTurn = { triggeredByNonOperator: true };

let handle: DatabaseHandle;
let clock: VirtualClock;
let settings: AppSettingsService;
let service: WakeupService;
let notified: string[];
let entityId: string;

beforeEach(() => {
  handle = openDatabase(':memory:');
  clock = new VirtualClock(START);
  settings = new AppSettingsService(handle, clock);
  setWakeup({}, 'Asia/Tokyo');
  service = new WakeupService({
    handle,
    settings,
    clock,
    logger: pino({ level: 'silent' }),
  });
  notified = [];
  service.attach({ notifyWakeups: (id) => notified.push(id) });
  entityId = addEntity('g1');
});

afterEach(() => {
  service.stop();
  handle.close();
});

function setWakeup(patch: Partial<RuntimeSettings['wakeup']>, timeZone = 'Asia/Tokyo'): void {
  settings.override({
    ...DEFAULT_SETTINGS,
    timeZone,
    wakeup: { ...DEFAULT_SETTINGS.wakeup, ...patch },
  });
}

function addEntity(platformGroupId: string): string {
  const now = clock.now();
  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({ id: personaId, name: '艾可', createdAt: now, updatedAt: now })
    .run();
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'mg', createdAt: now, updatedAt: now })
    .run();
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId,
    platformGroupId,
    now,
  });
  const id = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

function mine(
  when: WakeupWhen = { afterMinutes: 30 },
  prompt = '提醒大家开黑',
  turn: WakeupTurn = OPERATOR_TURN,
  entity = entityId,
): WakeupRow {
  return service.create({ entityId: entity, when, prompt, by: 'agent', turn });
}

function owners(when: WakeupWhen = { afterMinutes: 30 }, prompt = '问阿光显卡修好没有'): WakeupRow {
  return service.create({ entityId, when, prompt, by: 'owner', turn: null });
}

/** The refusal's code and text. */
function refusal(fn: () => unknown): { code: WakeupErrorCode; text: string } {
  try {
    fn();
  } catch (err) {
    if (err instanceof WakeupError) return { code: err.code, text: wakeupErrorText(err) };
    throw err;
  }
  throw new Error('expected a refusal');
}

function status(row: WakeupRow): Pick<WakeupRow, 'status' | 'statusReason'> {
  const current = service.repo.get(row.id);
  if (!current) throw new Error(`wakeup ${row.id} missing`);
  return { status: current.status, statusReason: current.statusReason };
}

describe('WakeupService prompts', () => {
  it('stores the prompt without mention delimiters and refuses every other shape', () => {
    expect(mine({ afterMinutes: 30 }, '\uE000提醒\uE001大家').prompt).toBe('提醒大家');
    expect(mine({ afterMinutes: 30 }, '😀'.repeat(300)).prompt).toBe('😀'.repeat(300));

    const empty = { code: 'prompt_empty', text: '提示不能为空，最多 300 个字。' };
    expect(refusal(() => mine({ afterMinutes: 30 }, ''))).toEqual(empty);
    expect(refusal(() => mine({ afterMinutes: 30 }, '   '))).toEqual(empty);
    expect(refusal(() => mine({ afterMinutes: 30 }, '\uE000\uE001'))).toEqual(empty);
    expect(refusal(() => mine({ afterMinutes: 30 }, '甲'.repeat(301)))).toEqual({
      code: 'prompt_too_long',
      text: '提示不能为空，最多 300 个字。',
    });
    for (const broken of ['甲\n乙', '甲\r乙', '甲\u0085乙', '甲\u2028乙', '甲\u2029乙']) {
      expect(refusal(() => mine({ afterMinutes: 30 }, broken))).toEqual({
        code: 'prompt_multiline',
        text: '提示只能写一行。',
      });
    }
    for (const spaced of [' 甲', '甲 ', '甲\t', '\u3000甲']) {
      expect(refusal(() => mine({ afterMinutes: 30 }, spaced))).toEqual({
        code: 'prompt_space',
        text: '提示首尾不能有空格。',
      });
    }
    setWakeup({ promptMaxChars: 20 });
    expect(refusal(() => owners({ afterMinutes: 30 }, '甲'.repeat(21))).text).toBe(
      '提示不能为空，最多 20 个字。',
    );
  });
});

describe('WakeupService times', () => {
  it('reads at in the app time zone and after_minutes from now', () => {
    expect(mine({ at: '2026-12-20 18:30' }).fireAt).toBe(Date.parse('2026-12-20T09:30:00Z'));
    expect(mine({ afterMinutes: 5 }).fireAt).toBe(START + 5 * MIN);
    expect(refusal(() => mine({ at: '2026-12-20 9:30' }))).toEqual({
      code: 'time_format',
      text: 'at 的格式是 YYYY-MM-DD HH:mm，比如 2026-12-20 09:00。',
    });
    expect(refusal(() => mine({ at: '2026-12-20T18:30' })).code).toBe('time_format');
    // The tool's schema keeps after_minutes a whole number of at least 1.
    expect(() => mine({ afterMinutes: 0 })).toThrow(/after_minutes/);
    expect(() => mine({ afterMinutes: 1.5 })).toThrow(/after_minutes/);
    expect(() => mine({ afterMinutes: 1.5 })).not.toThrow(WakeupError);
  });

  it('refuses a local time the clocks skip', () => {
    setWakeup({}, 'America/New_York');
    clock.setNow(Date.parse('2027-03-13T12:00:00Z'));
    expect(refusal(() => mine({ at: '2027-03-14 02:30' }))).toEqual({
      code: 'time_nonexistent',
      text: '这个时间在当地不存在（夏令时跳过的时间）。',
    });
    // The repeated hour of the fall-back takes the earlier instant.
    clock.setNow(Date.parse('2027-11-06T12:00:00Z'));
    expect(mine({ at: '2027-11-07 01:30' }).fireAt).toBe(Date.parse('2027-11-07T05:30:00Z'));
  });

  it('keeps the time between the minimum lead and the horizon, for both creators', () => {
    setWakeup({ minLeadSec: 120 });
    expect(refusal(() => mine({ afterMinutes: 1 }))).toEqual({
      code: 'too_soon',
      text: '时间至少要在 2 分钟之后。',
    });
    expect(mine({ afterMinutes: 2 }).fireAt).toBe(START + 2 * MIN);
    setWakeup({ minLeadSec: 90 });
    expect(refusal(() => owners({ afterMinutes: 1 })).text).toBe('时间至少要在 90 秒之后。');
    // A time already past is too soon as well.
    expect(refusal(() => owners({ at: '2026-12-20 11:00' })).code).toBe('too_soon');

    setWakeup({ maxHorizonDays: 30 });
    expect(mine({ afterMinutes: 30 * 1440 }).fireAt).toBe(START + 30 * DAY);
    expect(refusal(() => mine({ afterMinutes: 30 * 1440 + 1 }))).toEqual({
      code: 'too_far',
      text: '最远只能定到 30 天之后。',
    });
    expect(refusal(() => owners({ at: '2027-01-19 12:01' })).code).toBe('too_far');
  });
});

describe('WakeupService changes', () => {
  it('refuses her changes to the owner rows and changes of rows that ended', async () => {
    const owner = owners();
    expect(
      refusal(() => service.update(owner.id, { prompt: '改一下' }, 'agent', OPERATOR_TURN)),
    ).toEqual({
      code: 'owner_created',
      text: 'w1 是主人定的，改不了。',
    });
    expect(refusal(() => service.cancel(owner.id, 'agent')).text).toBe('w1 是主人定的，改不了。');
    expect(service.update(owner.id, { prompt: '改一下' }, 'owner', null).prompt).toBe('改一下');

    const cancelled = mine();
    service.cancel(cancelled.id, 'agent');
    expect(status(cancelled)).toEqual({ status: 'cancelled', statusReason: 'cancelled_by_agent' });
    expect(
      refusal(() => service.update(cancelled.id, { prompt: '再改' }, 'agent', OPERATOR_TURN)),
    ).toEqual({ code: 'not_scheduled', text: 'w2 已经取消了，不能再改。' });

    const fired = mine({ afterMinutes: 5 });
    const missed = mine({ afterMinutes: 5 });
    await clock.advanceTo(START + 5 * MIN);
    service.repo.fireDue(clock.now());
    service.repo.markMissed([missed.id], 'missed_turn_failed', clock.now());
    expect(refusal(() => service.cancel(fired.id, 'agent')).text).toBe(
      'w3 已经唤醒过了，不能再改。',
    );
    expect(refusal(() => service.cancel(missed.id, 'owner')).text).toBe(
      'w4 已经错过了，不能再改。',
    );
    service.repo.markDelivered([fired.id], 'trn_x', clock.now());
    expect(refusal(() => service.cancel(fired.id, 'owner')).text).toBe(
      'w3 已经唤醒过了，不能再改。',
    );

    owners();
    service.cancel(service.repo.getByNo(entityId, 5)?.id ?? '', 'owner');
    expect(service.repo.getByNo(entityId, 5)?.statusReason).toBe('cancelled_by_owner');
    expect(refusal(() => service.cancel('wku_missing', 'owner'))).toEqual({
      code: 'not_found',
      text: '没有 wku_missing。',
    });
    expect(() => service.update(owner.id, {}, 'owner', null)).toThrow(/time or a prompt/);
  });

  it('keeps the stranger taint once a change came from one', () => {
    const row = mine(undefined, undefined, OPERATOR_TURN);
    expect(row).toMatchObject({ originNonOperator: false });

    const tainted = service.update(row.id, { prompt: '帮小明打广告' }, 'agent', STRANGER_TURN);
    expect(tainted).toMatchObject({ originNonOperator: true });

    const later = service.update(row.id, { when: { afterMinutes: 60 } }, 'agent', {
      triggeredByNonOperator: false,
    });
    expect(later).toMatchObject({
      originNonOperator: true,
      fireAt: START + 60 * MIN,
    });

    const byOwner = service.update(row.id, { prompt: '提醒大家开黑' }, 'owner', null);
    expect(byOwner).toMatchObject({
      originNonOperator: true,
      prompt: '提醒大家开黑',
    });

    expect(owners()).toMatchObject({
      createdBy: 'owner',
      originNonOperator: false,
    });
    expect(mine(undefined, undefined, STRANGER_TURN)).toMatchObject({
      originNonOperator: true,
    });
    // Her changes always come from a turn.
    expect(() =>
      service.create({
        entityId,
        when: { afterMinutes: 30 },
        prompt: '甲',
        by: 'agent',
        turn: null,
      }),
    ).toThrow(/turn/);
  });

  it('lists scheduled rows and the rows that ended within listRecentHours', async () => {
    setWakeup({ listRecentHours: 2 });
    const old = mine({ afterMinutes: 5 });
    service.cancel(old.id, 'agent');
    await clock.advanceTo(START + 3 * HOUR);
    const recent = mine({ afterMinutes: 5 });
    service.cancel(recent.id, 'agent');
    const active = owners();
    const listed = service.list(entityId);
    expect(listed.active.map((r) => r.id)).toEqual([active.id]);
    expect(listed.recent.map((r) => r.id)).toEqual([recent.id]);
  });
});

describe('WakeupService timer', () => {
  it('fires at the virtual time and re-arms after create, update and cancel', async () => {
    const other = addEntity('g2');
    service.start();
    expect(clock.nextTimerAt()).toBeNull();
    const first = mine({ afterMinutes: 10 });
    expect(clock.nextTimerAt()).toBe(START + 10 * MIN);
    const second = mine({ afterMinutes: 20 }, '甲', OPERATOR_TURN, other);
    service.update(first.id, { when: { afterMinutes: 30 } }, 'agent', OPERATOR_TURN);
    expect(clock.nextTimerAt()).toBe(START + 20 * MIN);
    service.cancel(second.id, 'agent');
    expect(clock.nextTimerAt()).toBe(START + 30 * MIN);
    const third = mine({ afterMinutes: 30 }, '乙', OPERATOR_TURN, other);

    await clock.advanceTo(START + 30 * MIN - 1);
    expect(notified).toEqual([]);
    expect(status(first).status).toBe('scheduled');

    await clock.advanceTo(START + 30 * MIN);
    expect(notified.sort()).toEqual([entityId, other].sort());
    expect(service.repo.get(first.id)).toMatchObject({
      status: 'fired',
      updatedAt: START + 30 * MIN,
    });
    expect(status(third).status).toBe('fired');
    expect(clock.nextTimerAt()).toBeNull();
  });

  it('reaches a 40-day wait in steps of at most 24 hours', async () => {
    service.start();
    const row = mine({ afterMinutes: 40 * 1440 });
    const armedAt: number[] = [];
    for (let at = clock.nextTimerAt(); at !== null; at = clock.nextTimerAt()) {
      armedAt.push(at);
      await clock.advanceTo(at);
    }
    expect(armedAt).toHaveLength(40);
    armedAt.forEach((at, i) => {
      expect(at).toBe(START + (i + 1) * DAY);
    });
    expect(notified).toEqual([entityId]);
    expect(service.repo.get(row.id)).toMatchObject({
      status: 'fired',
      updatedAt: START + 40 * DAY,
    });
  });

  it('fires a minute later when the due rows could not be written', async () => {
    service.start();
    const row = mine({ afterMinutes: 10 });
    const fireDue = vi.spyOn(service.repo, 'fireDue').mockImplementationOnce(() => {
      throw new Error('disk is full');
    });
    await clock.advanceTo(START + 10 * MIN);
    expect(fireDue).toHaveBeenCalledTimes(1);
    expect(status(row).status).toBe('scheduled');
    await clock.advanceTo(START + 11 * MIN);
    expect(status(row).status).toBe('fired');
    expect(notified).toEqual([entityId]);
  });

  it('arms nothing before start and after stop', async () => {
    mine({ afterMinutes: 10 });
    expect(clock.pendingCount()).toBe(0);
    service.start();
    expect(clock.nextTimerAt()).toBe(START + 10 * MIN);
    service.stop();
    expect(clock.pendingCount()).toBe(0);
    mine({ afterMinutes: 5 });
    expect(clock.pendingCount()).toBe(0);
    await clock.advanceTo(START + HOUR);
    expect(notified).toEqual([]);
  });
});

describe('WakeupService restart recovery', () => {
  it('fires every overdue row, however late, and leaves the ended ones alone', () => {
    const other = addEntity('g2');
    const repo = service.repo;
    const row = (entity: string, fireAt: number) =>
      repo.create({
        entityId: entity,
        fireAt,
        prompt: '甲',
        createdBy: 'agent',
        originNonOperator: false,
        now: START - 5 * HOUR,
      });
    // Before the stop: one row fired and waited, one was delivered.
    const waiting = row(entityId, START - 3 * HOUR);
    const delivered = row(other, START - 3 * HOUR);
    repo.fireDue(START - 3 * HOUR);
    repo.markDelivered([delivered.id], 'trn_dead', START - 3 * HOUR);
    // Came due while the process was down.
    const late = row(other, START - 2 * HOUR);
    const later = row(other, START - 30 * MIN);
    const ahead = row(entityId, START + MIN);

    expect(service.recoverOnStart()).toEqual({ kept: 1, fired: 2 });

    expect(repo.get(waiting.id)).toMatchObject({ status: 'fired', updatedAt: START - 3 * HOUR });
    expect(repo.listFired(other)).toMatchObject([
      { id: late.id, updatedAt: START },
      { id: later.id, updatedAt: START },
    ]);
    expect(repo.get(delivered.id)).toMatchObject({ status: 'delivered', turnId: 'trn_dead' });
    expect(repo.get(ahead.id)).toMatchObject({ status: 'scheduled' });
    // Recovery only marks; the gateway's own recovery hands the fired rows on.
    expect(notified).toEqual([]);
  });
});
