import { z } from 'zod';
import type { SecretCipher } from '../../config/crypto.js';
import type { QqCredentials } from './client.js';

const qqCredentialsSchema = z.strictObject({
  appId: z.string().min(1),
  appSecret: z.string().min(1),
});

const CREDENTIALS_FORMAT_MESSAGE =
  '账号凭证内容格式不对；请编辑账号，同时重新填写 AppID 和 AppSecret';

/** The stored AppID and AppSecret cannot be read, so the owner has to enter both again. */
export class AccountCredentialsError extends Error {
  override name = 'AccountCredentialsError';
}

/** Decrypts and validates the credentials stored on an account row. */
export function readAccountCredentials(
  cipher: SecretCipher,
  credentialsEnc: string,
): QqCredentials {
  let plain: string;
  try {
    plain = cipher.decrypt(credentialsEnc);
  } catch (err) {
    throw new AccountCredentialsError(
      '账号凭证无法解密，可能是 EKU_MASTER_KEY 已更换；请编辑账号，同时重新填写 AppID 和 AppSecret',
      { cause: err },
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(plain);
  } catch (err) {
    throw new AccountCredentialsError(CREDENTIALS_FORMAT_MESSAGE, { cause: err });
  }
  const parsed = qqCredentialsSchema.safeParse(value);
  if (!parsed.success) {
    throw new AccountCredentialsError(CREDENTIALS_FORMAT_MESSAGE, { cause: parsed.error });
  }
  return parsed.data;
}
