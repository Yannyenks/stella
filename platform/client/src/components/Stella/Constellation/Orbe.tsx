import { useCallback, useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { useLiveEvents } from './live';

type VoiceState = { available: boolean; listening: boolean; wanted: boolean; installing?: boolean; error?: string | null; canToggle?: boolean };

const HEARD: Record<string, string> = { stop: 'Arrêt demandé', autoriser: 'Autorisé', refuser: 'Refusé' };

/** Stella parle : un son joue dans la page (synthèse vocale de la conversation). */
function useSpeaking() {
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => {
    const update = () => setSpeaking([...document.querySelectorAll('audio, video')].some((m) => !(m as HTMLMediaElement).paused));
    // Les événements des médias ne remontent pas : on les capte à la descente.
    for (const type of ['play', 'pause', 'ended']) document.addEventListener(type, update, true);
    return () => {
      for (const type of ['play', 'pause', 'ended']) document.removeEventListener(type, update, true);
    };
  }, []);
  return speaking;
}

/** Orbe vocal, en bas au centre : pulse quand Stella écoute ou parle. Un clic active ou coupe l'écoute. */
export default function Orbe() {
  const queryClient = useQueryClient();
  const speaking = useSpeaking();
  const [flash, setFlash] = useState<string | null>(null);
  const { data } = useQuery<VoiceState>({
    queryKey: ['stella', 'voice'],
    queryFn: () => request.get<VoiceState>('/api/stella/constellation/voice'),
    retry: false,
  });
  const toggle = useMutation({
    mutationFn: (listen: boolean) => request.post('/api/stella/constellation/voice', { listen }) as Promise<VoiceState>,
    onSuccess: (state) => queryClient.setQueryData(['stella', 'voice'], state),
  });

  useLiveEvents(
    useCallback(
      (e) => {
        if (e.kind === 'emergency_stop' && (e.data as { source?: string }).source === 'voice') setFlash('Arrêt demandé');
      },
      [],
    ),
  );
  // Messages « voice » du canal : état de l'écoute et mot entendu.
  useEffect(() => {
    const onVoice = (event: Event) => {
      const detail = (event as CustomEvent).detail as { heard?: string; ignored?: string; state?: VoiceState };
      if (detail.state) queryClient.setQueryData(['stella', 'voice'], detail.state);
      if (detail.heard) setFlash(detail.ignored ? `${HEARD[detail.heard] ?? detail.heard} : ${detail.ignored}` : (HEARD[detail.heard] ?? detail.heard));
    };
    window.addEventListener('stella-voice', onVoice);
    return () => window.removeEventListener('stella-voice', onVoice);
  }, [queryClient]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 3500);
    return () => clearTimeout(t);
  }, [flash]);

  if (!data) return null;
  const listening = data.listening;
  const state = speaking ? 'speaking' : listening ? 'listening' : 'idle';
  const caption =
    flash ??
    (data.installing
      ? 'Installation de l’écoute (première fois)…'
      : data.error
        ? data.error
        : !data.canToggle && !listening
          ? 'Le micro du PC s’active depuis le compte administrateur'
        : speaking
          ? 'Stella parle'
          : listening
            ? 'Dites « Stop » pour tout arrêter'
            : data.available
              ? 'Écoute coupée'
              : 'Écoute indisponible');

  return (
    <div className="cst-orb-wrap">
      <button
        type="button"
        className={`cst-orb is-${state}${flash ? ' is-flash' : ''}`}
        aria-pressed={listening}
        disabled={!data.available || !data.canToggle || data.installing || toggle.isLoading}
        onClick={() => toggle.mutate(!data.wanted)}
        aria-label={listening ? 'Couper l’écoute du micro' : 'Activer l’écoute du micro (mots « stop », « autoriser », « refuser »)'}
      >
        <span aria-hidden="true" />
      </button>
      <span className="cst-orb-caption" aria-live="polite">
        {caption}
      </span>
    </div>
  );
}
