import type { OidcLoginFailure } from '@eku-pi/shared';

const FAILURE_TEXT: Record<OidcLoginFailure, string> = {
  refused: '这个账号没有权限登录',
  expired: '登录已过期，请重新登录',
  cancelled: '登录没有完成，请重新登录',
  failed: '登录失败，请稍后重试',
};

/** The text for the reason in `?login=`; null for anything else. */
export function loginFailureText(search: string): string | null {
  const reason = new URLSearchParams(search).get('login') ?? '';
  return Object.hasOwn(FAILURE_TEXT, reason) ? FAILURE_TEXT[reason as OidcLoginFailure] : null;
}

/** Reads the reason and removes it from the address, so a reload or a logout does not show it. */
function takeLoginFailure(): string | null {
  const { search, pathname, hash } = window.location;
  if (!new URLSearchParams(search).has('login')) return null;
  window.history.replaceState(null, '', pathname + hash);
  return loginFailureText(search);
}

/** Why the single sign-on that led to this page load failed. */
export const OIDC_FAILURE = typeof window === 'undefined' ? null : takeLoginFailure();
