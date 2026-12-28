import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client.js';
import type { ProviderRow } from '../api/responses.js';

/** Service names by id; a deleted service keeps showing its id. */
function useServiceName(providerId: string | null): string | null {
  const providersQ = useQuery({
    queryKey: ['providers'],
    queryFn: () => apiFetch<{ providers: ProviderRow[] }>('/api/providers'),
  });
  return providersQ.data?.providers.find((p) => p.id === providerId)?.name ?? providerId;
}

export function ServiceName({ providerId }: { providerId: string }) {
  return useServiceName(providerId);
}

/** A model as `service / model`. */
export function ModelName({
  providerId,
  modelId,
}: {
  providerId: string | null;
  modelId: string | null;
}) {
  const service = useServiceName(providerId);
  return (
    <span className="break-words">
      {service ?? '—'} / {modelId ?? '—'}
    </span>
  );
}

/** The same for a model recorded as `service id/model id`. */
export function RecordedModel({ step }: { step: string }) {
  const at = step.indexOf('/');
  return <ModelName providerId={step.slice(0, at)} modelId={step.slice(at + 1)} />;
}
