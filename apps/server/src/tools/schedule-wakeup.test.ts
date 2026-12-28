import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { accounts, entities, modelGroups, personas } from '../db/schema.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_SETTINGS, type RuntimeSettings } from '../settings/runtime-settings.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { WakeupService, type WakeupTurn } from '../wakeup/service.js';
import { createScheduleWakeupTool, type ScheduleWakeupDetails } from './schedule-wakeup.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
// 12:00 in Tokyo.
const START = Date.parse('2026-12-20T03:00:00Z');

let handle: DatabaseHandle;
let clock: VirtualClock;
let settings: AppSettingsService;
let service: WakeupService;
let entityId: string;
let turn: WakeupTurn | null;

beforeEach(() => {
  handle = openDatabase(':memory:');
  clock = new VirtualClock(START);
  settings = new AppSettingsService(handle, clock);
  setWakeup({});
  service = new WakeupService({
    handle,
    settings,
    clock,
    logger: pino({ level: 'silent' }),
  });
  entityId = addEntity();
  turn = { triggeredByNonOperator: false };
});

afterEach(() => {
  handle.close();
});

function setWakeup(patch: Partial<RuntimeSettings['wakeup']>): void {
  settings.override({
    ...DEFAULT_SETTINGS,
    timeZone: 'Asia/Tokyo',
    wakeup: { ...DEFAULT_SETTINGS.wakeup, ...patch },
  });
}

function addEntity(): string {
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
    platformGroupId: newId('g'),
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

function newTool(entity = entityId) {
  return createScheduleWakeupTool({
    service,
    repo: service.repo,
    entityId: entity,
    settings,
    currentTurn: () => turn,
  });
}

type Params = {
  action: 'create' | 'list' | 'update' | 'cancel';
  id?: string;
  at?: string;
  after_minutes?: number;
  prompt?: string;
};

async function call(
  params: Params,
  entity = entityId,
): Promise<{ text: string; isError: boolean; details: ScheduleWakeupDetails }> {
  const tool = newTool(entity);
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const res = await tool.execute('call_1', params, undefined, undefined, {} as ToolCtx);
  const [block] = res.content;
  if (block?.type !== 'text' || res.content.length !== 1) throw new Error('expected one text');
  return {
    text: block.text,
    isError: (res as { isError?: boolean }).isError ?? false,
    details: res.details,
  };
}

async function text(params: Params): Promise<string> {
  return (await call(params)).text;
}

function owners(afterMinutes: number, prompt: string) {
  return service.create({
    entityId,
    when: { afterMinutes },
    prompt,
    by: 'owner',
    turn: null,
  });
}

describe('schedule_wakeup', () => {
  it('has a plain string enum for the action and a whole after_minutes of at least 1', () => {
    const schema = newTool().parameters as unknown as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
    expect(schema.required).toEqual(['action']);
    expect(schema.properties.action).toMatchObject({
      type: 'string',
      enum: ['create', 'list', 'update', 'cancel'],
    });
    expect(schema.properties.after_minutes).toMatchObject({ type: 'integer', minimum: 1 });
  });

  it('creates, updates and cancels her wakeups with the result texts', async () => {
    expect(await call({ action: 'create', after_minutes: 30, prompt: '提醒大家开黑' })).toEqual({
      text: '已定好 w1：2026-12-20 12:30 唤醒。',
      isError: false,
      details: { ok: true, action: 'create', id: 'w1' },
    });
    expect(await text({ action: 'create', at: '2026-12-21 20:00', prompt: '问阿光' })).toBe(
      '已定好 w2：2026-12-21 20:00 唤醒。',
    );
    expect(await call({ action: 'update', id: 'w1', at: '2026-12-20 20:00' })).toEqual({
      text: '已改好 w1：2026-12-20 20:00 唤醒，提示：提醒大家开黑',
      isError: false,
      details: { ok: true, action: 'update', id: 'w1' },
    });
    expect(await text({ action: 'update', id: 'w1', prompt: '提醒大家八点开黑' })).toBe(
      '已改好 w1：2026-12-20 20:00 唤醒，提示：提醒大家八点开黑',
    );
    expect(
      await text({ action: 'update', id: 'w2', after_minutes: 90, prompt: '问阿光修好没' }),
    ).toBe('已改好 w2：2026-12-20 13:30 唤醒，提示：问阿光修好没');
    expect(await call({ action: 'cancel', id: 'w2' })).toEqual({
      text: '已取消 w2。',
      isError: false,
      details: { ok: true, action: 'cancel', id: 'w2' },
    });
    expect(service.repo.getByNo(entityId, 1)).toMatchObject({
      createdBy: 'agent',
      prompt: '提醒大家八点开黑',
      status: 'scheduled',
    });
    expect(service.repo.getByNo(entityId, 2)?.statusReason).toBe('cancelled_by_agent');
  });

  it('refuses parameters that do not fit the action', async () => {
    const create = 'create 要填 prompt，以及 at 或 after_minutes 中的一个。';
    const list = 'list 不需要别的参数。';
    const update =
      'update 要填 id，以及要改的 at、after_minutes 或 prompt；at 和 after_minutes 只能填一个。';
    const cancel = 'cancel 只需要 id。';
    const cases: Array<[Params, string]> = [
      [{ action: 'create', after_minutes: 30 }, create],
      [{ action: 'create', prompt: '甲' }, create],
      [{ action: 'create', prompt: '甲', at: '2026-12-20 13:00', after_minutes: 30 }, create],
      [{ action: 'create', prompt: '甲', after_minutes: 30, id: 'w1' }, create],
      [{ action: 'list', id: 'w1' }, list],
      [{ action: 'list', prompt: '甲' }, list],
      [{ action: 'list', after_minutes: 30 }, list],
      [{ action: 'list', at: '2026-12-20 13:00' }, list],
      [{ action: 'update', prompt: '甲' }, update],
      [{ action: 'update', id: 'w1' }, update],
      [{ action: 'update', id: 'w1', at: '2026-12-20 13:00', after_minutes: 30 }, update],
      [{ action: 'cancel' }, cancel],
      [{ action: 'cancel', id: 'w1', prompt: '甲' }, cancel],
      [{ action: 'cancel', id: 'w1', after_minutes: 30 }, cancel],
    ];
    for (const [params, expected] of cases) {
      expect(await call(params)).toEqual({
        text: expected,
        isError: true,
        details: { ok: false, action: params.action, reason: 'rule' },
      });
    }
    expect(service.repo.listActive(entityId)).toEqual([]);
  });

  it('refuses an id that is not w and a number, and a number she does not have', async () => {
    for (const id of ['w0', 'w03', 'W3', '3', 'w3a', 'w', ' w3', 'wku_1']) {
      expect(await call({ action: 'cancel', id })).toEqual({
        text: 'id 的格式是 w 加数字，比如 w3。',
        isError: true,
        details: { ok: false, action: 'cancel', reason: 'id' },
      });
    }
    expect(await call({ action: 'update', id: 'w9', prompt: '甲' })).toEqual({
      text: '没有 w9。',
      isError: true,
      details: { ok: false, action: 'update', reason: 'not_found' },
    });
    expect(await text({ action: 'cancel', id: 'w99999999999999999999' })).toBe(
      '没有 w99999999999999999999。',
    );
    // Numbers belong to their chat.
    await call({ action: 'create', after_minutes: 30, prompt: '甲' }, addEntity());
    expect(await text({ action: 'cancel', id: 'w1' })).toBe('没有 w1。');
  });

  it('returns every refusal of the service as its text', async () => {
    setWakeup({ minLeadSec: 120, maxHorizonDays: 7 });
    const refused = async (params: Params) => {
      const res = await call(params);
      expect(res.isError).toBe(true);
      return res.text;
    };
    expect(await refused({ action: 'create', after_minutes: 1, prompt: '甲' })).toBe(
      '时间至少要在 2 分钟之后。',
    );
    expect(await refused({ action: 'create', after_minutes: 7 * 1440 + 1, prompt: '甲' })).toBe(
      '最远只能定到 7 天之后。',
    );
    expect(await refused({ action: 'create', at: '2026-12-20 9:00', prompt: '甲' })).toBe(
      'at 的格式是 YYYY-MM-DD HH:mm，比如 2026-12-20 09:00。',
    );
    expect(await refused({ action: 'create', after_minutes: 30, prompt: '' })).toBe(
      '提示不能为空，最多 300 个字。',
    );
    expect(await refused({ action: 'create', after_minutes: 30, prompt: '甲'.repeat(301) })).toBe(
      '提示不能为空，最多 300 个字。',
    );
    expect(await refused({ action: 'create', after_minutes: 30, prompt: '甲\n乙' })).toBe(
      '提示只能写一行。',
    );
    expect(await refused({ action: 'create', after_minutes: 30, prompt: '甲 ' })).toBe(
      '提示首尾不能有空格。',
    );

    owners(60, '问阿光显卡修好没有');
    await call({ action: 'create', after_minutes: 30, prompt: '提醒大家开黑' });
    expect(await call({ action: 'cancel', id: 'w1' })).toEqual({
      text: 'w1 是主人定的，改不了。',
      isError: true,
      details: { ok: false, action: 'cancel', reason: 'owner_created' },
    });
    expect(await refused({ action: 'update', id: 'w1', prompt: '甲' })).toBe(
      'w1 是主人定的，改不了。',
    );
    await call({ action: 'cancel', id: 'w2' });
    expect(await refused({ action: 'update', id: 'w2', prompt: '甲' })).toBe(
      'w2 已经取消了，不能再改。',
    );
  });

  it('refuses a local time the clocks skip', async () => {
    settings.override({ ...DEFAULT_SETTINGS, timeZone: 'America/New_York' });
    clock.setNow(Date.parse('2027-03-13T12:00:00Z'));
    expect(await call({ action: 'create', at: '2027-03-14 02:30', prompt: '甲' })).toEqual({
      text: '这个时间在当地不存在（夏令时跳过的时间）。',
      isError: true,
      details: { ok: false, action: 'create', reason: 'time_nonexistent' },
    });
  });

  it('lists the scheduled rows and the ones that ended recently', async () => {
    setWakeup({ listRecentHours: 24 });
    expect(await call({ action: 'list' })).toEqual({
      text: '现在没有待唤醒的，最近 24 小时也没有结束的。',
      isError: false,
      details: { ok: true, action: 'list', id: null },
    });

    await call({ action: 'create', after_minutes: 5, prompt: '早上好' }); // w1, fires
    await call({ action: 'create', after_minutes: 6, prompt: '点名' }); // w2, delivered
    await call({ action: 'create', after_minutes: 7, prompt: '过期' }); // w3, missed
    await call({ action: 'create', after_minutes: 60, prompt: '不用了' }); // w4, cancelled
    await clock.advanceTo(START + 10 * MIN);
    service.repo.fireDue(clock.now());
    const [, delivered, missed] = service.repo.listFired(entityId);
    service.repo.markDelivered([delivered?.id ?? ''], 'trn_2', clock.now());
    service.repo.markMissed([missed?.id ?? ''], 'missed_turn_failed', clock.now());
    await call({ action: 'cancel', id: 'w4' });
    expect(await text({ action: 'list' })).toBe(
      [
        '最近 24 小时结束的：',
        'w4｜2026-12-20 13:00｜已取消｜不用了',
        'w3｜2026-12-20 12:07｜错过了｜过期',
        'w2｜2026-12-20 12:06｜已唤醒｜点名',
        'w1｜2026-12-20 12:05｜已唤醒｜早上好',
      ].join('\n'),
    );

    await call({ action: 'create', at: '2026-12-21 20:00', prompt: '提醒大家今晚八点开黑' });
    owners(120, '问阿光显卡修好没有');
    expect(await text({ action: 'list' })).toBe(
      [
        '待唤醒：',
        'w6｜2026-12-20 14:10｜（主人定的）问阿光显卡修好没有',
        'w5｜2026-12-21 20:00｜提醒大家今晚八点开黑',
        '最近 24 小时结束的：',
        'w4｜2026-12-20 13:00｜已取消｜不用了',
        'w3｜2026-12-20 12:07｜错过了｜过期',
        'w2｜2026-12-20 12:06｜已唤醒｜点名',
        'w1｜2026-12-20 12:05｜已唤醒｜早上好',
      ].join('\n'),
    );

    // An ended row drops out of the list after listRecentHours; empty sections go.
    await clock.advanceTo(START + 25 * HOUR);
    await call({ action: 'cancel', id: 'w5' });
    service.repo.fireDue(clock.now());
    const [ownerRow] = service.repo.listFired(entityId);
    service.repo.markDelivered([ownerRow?.id ?? ''], 'trn_3', clock.now());
    await clock.advanceTo(START + 50 * HOUR);
    expect(await text({ action: 'list' })).toBe('现在没有待唤醒的，最近 24 小时也没有结束的。');
  });

  it('needs the turn for her changes', async () => {
    turn = null;
    await expect(call({ action: 'create', after_minutes: 30, prompt: '甲' })).rejects.toThrow(
      /outside a turn/,
    );
    expect(await text({ action: 'list' })).toBe('现在没有待唤醒的，最近 24 小时也没有结束的。');
  });
});
