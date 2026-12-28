import { useState } from 'react';
import { apiFetch } from '../api/client.js';
import type { AuthMeResponse } from '../api/responses.js';
import { Button } from '../components/ui/button.js';
import { Field, Input } from '../components/ui/input.js';
import { InlineBanner } from '../components/ui/status.js';
import { OIDC_FAILURE } from '../login-failure.js';

export function LoginPage({
  authMode,
  providerName,
  onSuccess,
}: {
  authMode: AuthMeResponse['authMode'];
  /** What the OIDC provider is called; empty when it has no name. */
  providerName: string;
  onSuccess: () => void;
}) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(OIDC_FAILURE);
  const [submitting, setSubmitting] = useState(false);

  const handleLocalLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--color-canvas)] flex items-center justify-center p-4">
      <div className="w-full max-w-[360px] bg-[var(--color-paper)] rounded-[var(--radius-frame)] shadow-raised p-6 space-y-5">
        <div className="space-y-4">
          <span className="w-8 h-8 rounded-[8px] bg-[var(--color-contrast)] text-[var(--color-ink-inverse)] flex items-center justify-center text-[18px] leading-none font-medium select-none">
            π
          </span>
          <div className="space-y-1">
            <h1 className="text-[15px] leading-5 font-medium">登录 Eku π</h1>
            <p className="text-[13px] text-[var(--color-graphite)]">机器人的管理控制台</p>
          </div>
        </div>

        {error && <InlineBanner tone="destructive" title={error} />}

        {authMode === 'oidc' ? (
          <Button
            variant="primary"
            className="w-full"
            onClick={() => {
              window.location.assign('/api/auth/oidc/start');
            }}
          >
            使用 {providerName || 'SSO'} 登录
          </Button>
        ) : (
          <form onSubmit={handleLocalLogin} className="space-y-4">
            <Field label="管理员密码" help="环境变量 LOCAL_ADMIN_PASSWORD 的值">
              <Input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入密码"
                required
              />
            </Field>
            <Button type="submit" variant="primary" className="w-full" disabled={submitting}>
              {submitting ? '正在验证…' : '登录'}
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}
