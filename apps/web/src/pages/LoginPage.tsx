import { useState } from 'react';
import { apiFetch } from '../api/client.js';
import type { AuthMeResponse } from '../api/responses.js';
import mark from '../assets/touch-icon.png';
import { Button } from '../components/ui/button.js';
import { Field, Input } from '../components/ui/input.js';
import { InlineBanner } from '../components/ui/status.js';
import { Wordmark } from '../components/Wordmark.js';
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
        <div className="pt-2 pb-1 flex flex-col items-center gap-4">
          <img
            src={mark}
            alt=""
            width={96}
            height={96}
            className="rounded-[20px]"
            draggable={false}
          />
          <h1>
            <Wordmark className="block h-[30px] w-auto" />
          </h1>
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
            <Field label="管理员密码">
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
