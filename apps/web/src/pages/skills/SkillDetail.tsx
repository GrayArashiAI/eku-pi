import type { SkillContentDto, SkillDto } from '@eku-pi/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiFetch } from '../../api/client.js';
import { DetailFrame } from '../../components/DetailPane.js';
import { Fact, Facts, Frame } from '../../components/ui/page.js';
import { InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import { formatBytes } from '../format.js';
import { hasScripts, shortCommit, skillFileUrl, skillUrl } from './skill-view.js';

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

/** What a SKILL.md says, as the model reads it. */
export function SkillText({ text }: { text: string }) {
  return (
    <pre className="font-mono text-[12px] leading-[18px] whitespace-pre-wrap [overflow-wrap:anywhere] bg-[var(--color-paper)] shadow-raised rounded-[var(--radius-chip)] p-3">
      {text}
    </pre>
  );
}

export const SCRIPTS_HINT = '带有脚本，角色能看到内容，不能直接运行';

/** One skill: where it is from, what it tells the model, and its other files. */
export function SkillDetail({ skill }: { skill: SkillDto }) {
  const contentQ = useQuery({
    // An update brings other files.
    queryKey: ['skills', skill.id, 'content', skill.commit],
    queryFn: () => apiFetch<SkillContentDto>(`/api/skills/${skill.id}/content`),
  });
  const files = contentQ.data?.files ?? [];
  return (
    <>
      <DetailFrame title={skill.name} description={skill.description}>
        <Facts>
          <Fact label="GitHub">
            <GithubLink href={skillUrl(skill)}>
              {skill.path === '' ? skill.repo : `${skill.repo}/${skill.path}`}
            </GithubLink>
          </Fact>
          <Fact label="版本">
            {shortCommit(skill.commit)}
            <span className="text-[var(--color-graphite)] tabular-nums">
              {' '}
              · {new Date(skill.updatedAt).toLocaleDateString('zh-CN')} 下载
            </span>
          </Fact>
          {hasScripts(files) && <Fact label="脚本">{SCRIPTS_HINT}</Fact>}
        </Facts>
      </DetailFrame>
      <Frame title="正文" body="plain">
        {contentQ.isError ? (
          <InlineBanner tone="destructive" title={contentQ.error.message} />
        ) : contentQ.data ? (
          <SkillText text={contentQ.data.body} />
        ) : (
          <SkeletonRows rows={6} />
        )}
      </Frame>
      {files.length > 1 && (
        <Frame title="文件" count={files.length} body="list">
          <ul className="divide-y divide-[var(--color-divider)] text-[13px] leading-[18px]">
            {files.map((file) => (
              <li key={file.path} className="flex justify-between gap-3 px-3 py-2">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <GithubLink href={skillFileUrl(skill, file.path)}>{file.path}</GithubLink>
                </span>
                <span className="shrink-0 text-[var(--color-graphite)] tabular-nums">
                  {formatBytes(file.size)}
                </span>
              </li>
            ))}
          </ul>
        </Frame>
      )}
    </>
  );
}
