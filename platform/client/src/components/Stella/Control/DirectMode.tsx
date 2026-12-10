import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';

type DirectState = { available: boolean; direct: boolean; until: number | null; canToggle?: boolean };

const left = (until: number | null) => {
  if (!until) return '';
  const minutes = Math.max(0, Math.round((until - Date.now()) / 60000));
  return minutes >= 1 ? `encore ${minutes} min` : 'moins d’une minute';
};

/**
 * Mode direct : vous donnez la main à Stella, qui pilote le vrai curseur et le clavier sur votre
 * écran, à vitesse machine. Bougez la souris ou touchez le clavier : vous reprenez la main.
 */
export default function DirectMode() {
  const queryClient = useQueryClient();
  const [, tick] = useState(0);
  const { data } = useQuery<DirectState>({
    queryKey: ['stella', 'direct'],
    queryFn: () => request.get<DirectState>('/api/stella/control/direct'),
    refetchInterval: 1500,
    retry: false,
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => request.post('/api/stella/control/direct', { enabled, minutes: 30 }) as Promise<DirectState>,
    onSuccess: (state) => queryClient.setQueryData(['stella', 'direct'], state),
  });
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15000);
    return () => clearInterval(t);
  }, []);

  if (!data?.available) return null;
  const on = data.direct;
  return (
    <div className={`stc-direct${on ? ' is-on' : ''}`} role="group" aria-label="Mode direct">
      <div>
        <strong>{on ? 'Stella pilote votre écran' : 'Mode direct'}</strong>
        <p>
          {on
            ? `Elle clique et remplit les champs elle-même, bien plus vite qu’une main (${left(data.until)}). Bougez la souris ou touchez le clavier pour reprendre la main.`
            : 'Donnez la main à Stella : elle clique et tape directement sur votre écran, à vitesse machine. Sinon, elle travaille en parallèle sur ses écrans invisibles.'}
        </p>
      </div>
      {data.canToggle ? (
        <button type="button" className={on ? '' : 'is-main'} disabled={toggle.isLoading} onClick={() => toggle.mutate(!on)}>
          {on ? 'Reprendre la main' : 'Lui donner la main'}
          <span className="stc-lbl">&nbsp;(Ctrl+Alt+D)</span>
        </button>
      ) : (
        <small>Réservé à l’administrateur du poste (souris et clavier du PC).</small>
      )}
    </div>
  );
}
