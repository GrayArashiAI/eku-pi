import type { ReactNode } from 'react';

/** A link in a text or in a list of facts to a page on GitHub. */
export function GithubLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="underline decoration-[var(--color-track)] hover:decoration-current [overflow-wrap:anywhere]"
    >
      {children}
    </a>
  );
}
