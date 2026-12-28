import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client.js';
import type { StickerPackRow } from '../../api/responses.js';

export function useStickerPacks() {
  return useQuery({
    queryKey: ['sticker-packs'],
    queryFn: () => apiFetch<{ stickerPacks: StickerPackRow[] }>('/api/sticker-packs'),
  });
}
