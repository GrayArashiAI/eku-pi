import { describe, expect, it } from 'vitest';
import { handle } from '../test-harness/db-fixture.js';
import { AlertRepository } from './alerts.js';

describe('alerts', () => {
  it('records and acknowledges alerts', () => {
    const alertRepo = new AlertRepository(handle);
    const alertId = alertRepo.record({
      code: 'MODEL_DEPRECATED',
      severity: 'warn',
      source: 'provider',
      title: '模型已停用',
    });
    const counts = () => [
      alertRepo.list({ acknowledged: false }).length,
      alertRepo.list({ acknowledged: true }).length,
      alertRepo.countUnacknowledged(),
    ];
    expect(counts()).toEqual([1, 0, 1]);
    alertRepo.acknowledge(alertId);
    expect(counts()).toEqual([0, 1, 0]);
  });

  it('lists the last raised one first', () => {
    const repo = new AlertRepository(handle);
    const raise = (title: string, now: number) =>
      repo.record({
        code: 'MODEL_DEPRECATED',
        severity: 'warn',
        source: title,
        title,
        now,
        countInto: 'unread',
      });
    raise('先', 1000);
    raise('后', 2000);
    raise('先', 3000);
    const listed = repo.list({ limit: 2 });
    expect(listed.map((a) => [a.title, a.count])).toEqual([
      ['先', 2],
      ['后', 1],
    ]);
  });
});
