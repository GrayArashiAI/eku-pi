import { describe, expect, it } from 'vitest';
import { DecisionFailedError, type DecisionRequest } from '../providers/decision/types.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  choiceAnswer,
  createFakeDecisionClient,
  noulAnswer,
  scoreAnswer,
} from './fake-decision.js';

const SCOPE = { entityId: 'ent1', groupId: 'grp1', modelGroupId: 'mg1' };

const REQUEST: DecisionRequest = {
  input: [
    { type: 'text', text: '<chat>' },
    { type: 'image', mimeType: 'image/png', data: Buffer.from([1]) },
    { type: 'text', text: '</chat>' },
  ],
  questions: [
    {
      id: 'to.self.m4',
      question: {
        type: 'noul',
        instructions: '叫我吗？',
        trueDescription: '是',
        falseDescription: '否',
      },
    },
    {
      id: 'to.self.m5',
      question: {
        type: 'noul',
        instructions: '叫我吗？',
        trueDescription: '是',
        falseDescription: '否',
      },
    },
    {
      id: 'chime.m5',
      question: { type: 'score', instructions: '插话吗？', levels: ['不', '想', '很想'] },
    },
    {
      id: 'think',
      question: { type: 'choice', instructions: '想多久？', options: { low: '', high: '' } },
    },
  ],
};

const signal = () => new AbortController().signal;

describe('createFakeDecisionClient', () => {
  it('answers unmatched questions with the lowest answer and records the request', async () => {
    const fake = createFakeDecisionClient();
    const result = await fake.client.decide(REQUEST, SCOPE, signal());
    expect(Object.fromEntries(result.answers)).toEqual({
      'to.self.m4': { type: 'noul', probability: 0 },
      'to.self.m5': { type: 'noul', probability: 0 },
      'chime.m5': { type: 'score', levels: [1, 0, 0], notLowest: 0 },
      think: { type: 'choice', choice: 'low', probabilities: { low: 1, high: 0 } },
    });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      scope: SCOPE,
      ids: ['to.self.m4', 'to.self.m5', 'chime.m5', 'think'],
      inputText: '<chat></chat>',
    });
    expect(fake.requests[0]?.questions[2]?.question).toMatchObject({ instructions: '插话吗？' });
  });

  it('answers with the first matching rule: exact id, pattern or function', async () => {
    const fake = createFakeDecisionClient({
      rules: [
        { match: 'to.self.m5', answer: noulAnswer(0.9) },
        { match: /^to\.self\./, answer: noulAnswer(0.2) },
        { match: /^chime\./, answer: scoreAnswer([1, 1, 2]) },
        {
          match: 'think',
          answer: (_q, request) =>
            choiceAnswer(request.questions.length > 3 ? 'high' : 'low', {
              low: 0.4,
              high: 0.6,
            }),
        },
      ],
    });
    const result = await fake.client.decide(REQUEST, SCOPE, signal());
    expect(result.answers.get('to.self.m4')).toEqual({ type: 'noul', probability: 0.2 });
    expect(result.answers.get('to.self.m5')).toEqual({ type: 'noul', probability: 0.9 });
    expect(result.answers.get('chime.m5')).toEqual({
      type: 'score',
      levels: [0.25, 0.25, 0.5],
      notLowest: 0.75,
    });
    expect(result.answers.get('think')).toMatchObject({ choice: 'high' });
  });

  it('fails loudly when a rule answers the wrong shape', async () => {
    const fake = createFakeDecisionClient({
      rules: [{ match: 'chime.m5', answer: noulAnswer(1) }],
    });
    await expect(fake.client.decide(REQUEST, SCOPE, signal())).rejects.toThrow('asked score');
  });

  it('fails, hangs and reports unconfigured scopes on request', async () => {
    const fake = createFakeDecisionClient();
    fake.failNext();
    await expect(fake.client.decide(REQUEST, SCOPE, signal())).rejects.toBeInstanceOf(
      DecisionFailedError,
    );

    fake.hangNext();
    const controller = new AbortController();
    const hanging = fake.client.decide(REQUEST, SCOPE, controller.signal);
    controller.abort();
    await expect(hanging).rejects.toMatchObject({ name: 'AbortError' });

    await expect(fake.client.decide(REQUEST, SCOPE, signal())).resolves.toBeDefined();
    expect(fake.requests).toHaveLength(3);

    const off = createFakeDecisionClient({ configured: false });
    expect(off.client.isConfigured(SCOPE)).toBe(false);
    await expect(off.client.decide(REQUEST, SCOPE, signal())).rejects.toBeInstanceOf(
      DecisionFailedError,
    );
  });

  it('waits its latency on the virtual clock', async () => {
    const clock = new VirtualClock();
    const fake = createFakeDecisionClient({ clock, latencyMs: 1_500 });
    let settled = false;
    const pending = fake.client.decide(REQUEST, SCOPE, signal()).finally(() => {
      settled = true;
    });
    await clock.advanceBy(1_499);
    expect(settled).toBe(false);
    await clock.advanceBy(1);
    expect((await pending).durationMs).toBe(1_500);
  });
});
