import { ENV_VAR_NAME_REGEX } from '@eku-pi/shared';
import type { SecretCipher } from './crypto.js';

const FORBIDDEN_EXACT = new Set([
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'PATH',
  'HOME',
  'PWD',
  'HOSTNAME',
  'PORT',
  'HOST',
  'DATA_DIR',
  'PUBLIC_ORIGIN',
  'AUTH_MODE',
  'LOG_LEVEL',
]);

const FORBIDDEN_PREFIXES = [
  'EKU_',
  'OIDC_',
  'LOCAL_ADMIN_',
  'SANDBOX_',
  'UPDATER_',
  'NODE_',
  'NPM_',
  'PNPM_',
  'LC_',
  'XDG_',
  'DOCKER_',
];

export function isForbiddenEnvVarName(name: string): boolean {
  if (!ENV_VAR_NAME_REGEX.test(name)) return true;
  if (FORBIDDEN_EXACT.has(name)) return true;
  return FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function resolveProviderSecret(
  providerRow: {
    secretSource: string;
    envVarName: string | null;
    secretEnc: string;
  },
  cipher: SecretCipher,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (providerRow.secretSource === 'none') {
    return '';
  }
  if (providerRow.secretSource === 'env') {
    const varName = providerRow.envVarName?.trim() ?? '';
    if (!varName || isForbiddenEnvVarName(varName)) {
      throw new Error(`不允许引用环境变量 "${varName}"`);
    }
    const val = env[varName]?.trim();
    if (!val) {
      throw new Error(`环境变量 ${varName} 没有设置或为空；设置后要重新创建容器或重启服务才会生效`);
    }
    return val;
  }
  if (!providerRow.secretEnc) {
    throw new Error('该服务尚未配置密钥');
  }
  return cipher.decrypt(providerRow.secretEnc);
}

export function isEnvKeyConfigured(
  envVarName: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!envVarName || isForbiddenEnvVarName(envVarName)) return false;
  return Boolean(env[envVarName]?.trim());
}
