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
});
