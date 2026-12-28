import { expect, it } from 'vitest';
import { loginFailureText } from './login-failure.js';

it('has a text for each reason the server sends and none for anything else', () => {
  expect(loginFailureText('?login=refused')).toBe('这个账号没有权限登录');
  expect(loginFailureText('?login=expired')).toBe('登录已过期，请重新登录');
  expect(loginFailureText('?login=constructor')).toBeNull();
  expect(loginFailureText('')).toBeNull();
});
