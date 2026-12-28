/**
 * The avatar a person or a bot has now, by the openid the app knows them under. QQ's documentation
 * leaves this address out; it needs no credential, and an openid it does not know gets QQ's
 * default picture.
 */
export function qqAvatarUrl(appId: string, openid: string, size: 100 | 640): string {
  return `https://thirdqq.qlogo.cn/qqapp/${encodeURIComponent(appId)}/${encodeURIComponent(openid)}/${size}`;
}
