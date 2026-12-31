import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import type { AccountRow, EntityRow } from '../../api/responses.js';
import { Button } from '../../components/ui/button.js';
import { EmptyState, InlineBanner, SkeletonRows } from '../../components/ui/status.js';
import type { NavKey } from '../../nav.js';
import { FileBrowser } from './FileBrowser.js';
import { PlaceList } from './PlaceList.js';
import { type Place, SHARED, targetOf, whereFrom } from './places.js';

/** The shared area and the workspace of every chat on the left; on the right the files of one. */
export function FilesPage({
  target,
  onNavigate,
}: {
  /** A place and the folders on the way to the open one, as `targetOf` writes them. */
  target: string | undefined;
  onNavigate: (tab: NavKey, target?: string) => void;
}) {
  const entitiesQ = useQuery({
    queryKey: ['entities'],
    queryFn: () => apiFetch<{ entities: EntityRow[] }>('/api/entities'),
  });
  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => apiFetch<{ accounts: AccountRow[] }>('/api/accounts'),
  });
  const accounts = accountsQ.data?.accounts ?? [];
  const chats = (entitiesQ.data?.entities ?? []).map(
    (chat): Place => ({ id: chat.id, name: chat.targetLabel, chat }),
  );
  const places = [SHARED, ...chats];
  const { place: placeId, way } = whereFrom(target);
  const place = places.find((p) => p.id === placeId);

  return (
    <div className="relative h-full flex">
      <div
        className={`w-full md:w-[260px] shrink-0 flex-col md:border-r border-[var(--color-hairline)] ${
          target === undefined ? 'flex' : 'hidden md:flex'
        }`}
      >
        <PlaceList
          chats={chats}
          selected={placeId}
          botOf={({ chat }) =>
            accounts.length > 1 ? accounts.find((a) => a.id === chat?.accountId)?.name : undefined
          }
          onOpen={({ id }) => onNavigate('files', targetOf({ place: id, way: [] }))}
        >
          {entitiesQ.error ? (
            <InlineBanner
              tone="destructive"
              title="对话加载失败"
              detail={entitiesQ.error.message}
            />
          ) : entitiesQ.data === undefined ? (
            <SkeletonRows rows={4} />
          ) : (
            chats.length === 0 && (
              <p className="px-2.5 py-1 text-[var(--color-graphite)]">
                在「对话接入」里添加聊天后会显示在这里。
              </p>
            )
          )}
        </PlaceList>
      </div>

      {/* On a phone it keeps its size behind the list, so that nothing moves when it shows. */}
      <div
        className={`flex flex-1 min-w-0 flex-col ${
          target === undefined ? 'max-md:invisible max-md:absolute max-md:inset-0' : ''
        }`}
      >
        {place ? (
          <FileBrowser
            place={place}
            places={places}
            way={way}
            onOpen={(where) => onNavigate('files', targetOf(where))}
            onBack={() => onNavigate('files')}
            onNavigate={onNavigate}
          />
        ) : entitiesQ.data ? (
          <EmptyState
            title="没有这个对话"
            description="它的接入可能已经移除，工作区的文件还留在主机上。"
            action={
              <Button onClick={() => onNavigate('files', targetOf({ place: SHARED.id, way: [] }))}>
                打开共享区域
              </Button>
            }
          />
        ) : (
          !entitiesQ.error && (
            <div className="p-4">
              <SkeletonRows rows={5} />
            </div>
          )
        )}
      </div>
    </div>
  );
}
