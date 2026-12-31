import { expect, it } from 'vitest';
import { errorText } from './error-text.js';

it('says what is known of a failure', () => {
  expect(errorText(new Error('一'))).toBe('一');
  expect(errorText('二')).toBe('二');
  // What Node throws when a host has several addresses and none of them answers.
  const refused = ['::1', '127.0.0.1'].map((a) => new Error(`connect ECONNREFUSED ${a}:9222`));
  expect(errorText(new AggregateError(refused))).toBe(
    'connect ECONNREFUSED ::1:9222; connect ECONNREFUSED 127.0.0.1:9222',
  );
});
