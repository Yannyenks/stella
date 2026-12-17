import { useCallback, useEffect, useRef, useState } from 'react';
import { dataService } from 'librechat-data-provider';
import { useChatContext } from '@librechat/chat/react';
import './voice.css';

type Phase = 'pret' | 'ecoute' | 'transcription' | 'reflexion' | 'parole' | 'erreur';

const LABELS: Record<Phase, string> = {
  pret: 'Touchez l’orbe pour parler',
  ecoute: 'Je vous écoute…',
  transcription: 'Je transcris…',
  reflexion: 'Stella réfléchit…',
  parole: 'Stella vous répond',
  erreur: 'Un problème est survenu',
};

/** Silence qui marque la fin d'une phrase, et limites d'une prise de parole. */
const END_SILENCE_MS = 1100;
const MAX_TURN_MS = 30_000;
const NO_SPEECH_MS = 12_000;

/**
 * Morceaux à prononcer : la première phrase seule (pour parler au plus vite), puis des groupes de
 * phrases d'environ 220 caractères. Le Markdown est retiré.
 */
function toChunks(text: string): string[] {
  const clean = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>`|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences = clean.match(/[^.!?…]+[.!?…]+["»”)]?|[^.!?…]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const chunks: string[] = [];
  for (const sentence of sentences) {
    const last = chunks.length - 1;
    if (chunks.length > 1 && chunks[last].length + sentence.length < 220) chunks[last] = `${chunks[last]} ${sentence}`;
    else chunks.push(sentence);
  }
  return chunks;
}

/** Texte affiché d'une réponse : champ texte, ou morceaux de contenu de type texte. */
function replyText(message: { text?: string; content?: unknown[] } | undefined): string {
  if (!message) return '';
  if (message.text) return message.text;
  return (message.content ?? [])
    .map((part) => {
      const p = part as { type?: string; text?: string | { value?: string } };
      if (p?.type !== 'text') return '';
      return typeof p.text === 'string' ? p.text : (p.text?.value ?? '');
    })
    .join('\n')
    .trim();
}

/**
 * Mode vocal de STELLA : une conversation à la voix, mains libres. Stella écoute, détecte la fin
 * de la phrase, l'envoie, lit sa réponse à voix haute, puis écoute de nouveau. Échap ou l'orbe
 * pour arrêter. Toucher l'orbe pendant qu'elle parle l'interrompt et rend la parole.
 */
export default function VoiceMode() {
  const { ask, isSubmitting, getMessages } = useChatContext();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('pret');
  const [heard, setHeard] = useState('');
  const [error, setError] = useState('');
  const [level, setLevel] = useState(0);

  const active = useRef(false);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const waitingReply = useRef(false);
  const sawSubmitting = useRef(false);
  const listenRef = useRef<() => void>(() => undefined);
  /** Numéro de la lecture en cours : une interruption l'invalide. */
  const speakTurn = useRef(0);

  const stopAudio = () => {
    audio.current?.pause();
    if (audio.current?.src) URL.revokeObjectURL(audio.current.src);
    audio.current = null;
  };

  const close = useCallback(() => {
    active.current = false;
    waitingReply.current = false;
    if (recorder.current?.state === 'recording') recorder.current.stop();
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    stopAudio();
    setOpen(false);
    setPhase('pret');
    setLevel(0);
  }, []);

  const fail = useCallback((message: string) => {
    setError(message);
    setPhase('erreur');
  }, []);

  /** Lit la réponse à voix haute, puis rend la parole. */
  /**
   * Lit la réponse phrase par phrase : la première est prononcée dès qu'elle est prête, les
   * suivantes sont préparées pendant que Stella parle. Toucher l'orbe interrompt la lecture.
   */
  const speak = useCallback(async (text: string) => {
    if (!active.current) return;
    const turn = ++speakTurn.current;
    const spoken = text.replace(/```[\s\S]*?```/g, ' (code affiché à l’écran) ').slice(0, 4000);
    const chunks = toChunks(spoken);
    if (!chunks.length) return listenRef.current();
    setPhase('parole');
    const synth = (chunk: string) => {
      const form = new FormData();
      form.append('input', chunk);
      form.append('voice', 'stella');
      return dataService.textToSpeech(form);
    };
    const still = () => active.current && speakTurn.current === turn;
    try {
      let next = synth(chunks[0]);
      for (let i = 0; i < chunks.length; i++) {
        const data = await next;
        if (!still()) return;
        if (i + 1 < chunks.length) next = synth(chunks[i + 1]);
        await new Promise<void>((resolve) => {
          const player = new Audio(URL.createObjectURL(new Blob([data], { type: 'audio/mpeg' })));
          audio.current = player;
          player.onended = () => resolve();
          player.onerror = () => resolve();
          player.onpause = () => resolve();
          player.play().catch(() => resolve());
        });
        stopAudio();
        if (!still()) return;
      }
    } catch {
      // Voix indisponible : la réponse reste lisible à l'écran, la conversation continue.
    }
    if (still()) listenRef.current();
  }, []);

  /** Écoute une phrase : s'arrête après un court silence, transcrit, envoie. */
  const listen = useCallback(async () => {
    if (!active.current) return;
    setError('');
    setPhase('ecoute');
    try {
      stream.current ??= await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      return fail('Micro inaccessible : autorisez-le dans le navigateur (icône du cadenas).');
    }
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream.current).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const chunks: Blob[] = [];
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    const rec = new MediaRecorder(stream.current, mime ? { mimeType: mime } : undefined);
    recorder.current = rec;
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    const started = Date.now();
    // Plancher de bruit : suit le niveau le plus bas (descend aussitôt, remonte lentement). On peut
    // donc parler dès la première seconde : la voix n'est jamais apprise comme du bruit de fond.
    let noise = 0.004;
    let spoke = false;
    let lastVoice = 0;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((s, v) => s + v * v, 0) / samples.length);
      setLevel(Math.min(1, rms * 12));
      const now = Date.now();
      noise = rms < noise ? rms : noise * 0.995 + rms * 0.005;
      if (rms > Math.max(0.015, noise * 3)) {
        spoke = true;
        lastVoice = now;
      }
      const ended = spoke && now - lastVoice > END_SILENCE_MS;
      if (ended || now - started > MAX_TURN_MS || (!spoke && now - started > NO_SPEECH_MS) || !active.current) {
        window.clearInterval(timer);
        if (rec.state === 'recording') rec.stop();
      }
    }, 50);

    rec.onstop = async () => {
      window.clearInterval(timer);
      setLevel(0);
      ctx.close().catch(() => undefined);
      if (!active.current) return;
      if (!spoke) {
        setPhase('pret');
        return; // personne n'a parlé : l'orbe attend un toucher
      }
      setPhase('transcription');
      try {
        const form = new FormData();
        form.append('audio', new Blob(chunks, { type: rec.mimeType || 'audio/webm' }), 'parole.webm');
        form.append('language', 'fr');
        const { text } = await dataService.speechToText(form);
        const said = (text ?? '').trim();
        if (!active.current) return;
        if (!said) return listenRef.current();
        setHeard(said);
        setPhase('reflexion');
        waitingReply.current = true;
        sawSubmitting.current = false;
        ask({ text: said });
      } catch {
        fail('Transcription impossible : la voix de STELLA est-elle démarrée ?');
      }
    };
    rec.start(250);
  }, [ask, fail]);
  listenRef.current = listen;

  // Fin de la réponse : elle est lue à voix haute.
  useEffect(() => {
    if (!waitingReply.current) return;
    if (isSubmitting) {
      sawSubmitting.current = true;
      return;
    }
    if (!sawSubmitting.current) return;
    waitingReply.current = false;
    const messages = getMessages() ?? [];
    const last = [...messages].reverse().find((m) => !m.isCreatedByUser);
    speak(replyText(last as { text?: string; content?: unknown[] }));
  }, [isSubmitting, getMessages, speak]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  useEffect(() => () => close(), [close]);

  const start = () => {
    active.current = true;
    setOpen(true);
    setHeard('');
    listen();
  };

  /** L'orbe : écouter, ou interrompre Stella pour reprendre la parole. */
  const onOrb = () => {
    if (phase === 'parole') {
      speakTurn.current++;
      stopAudio();
      return listen();
    }
    if (phase === 'ecoute') {
      if (recorder.current?.state === 'recording') recorder.current.stop();
      return;
    }
    if (phase === 'pret' || phase === 'erreur') listen();
  };

  return (
    <>
      <button type="button" className="stv-trigger" onClick={open ? close : start} aria-pressed={open} title="Parler à Stella (mode vocal mains libres)">
        <span className="stv-trigger-dot" aria-hidden="true" />
        <span className="stv-trigger-label">{open ? 'Arrêter la voix' : 'Parler à Stella'}</span>
      </button>

      {open && (
        <div className="stv-panel" role="dialog" aria-label="Mode vocal de Stella">
          <button
            type="button"
            className={`stv-orb is-${phase}`}
            style={{ ['--stv-level' as string]: String(level) }}
            onClick={onOrb}
            aria-label={phase === 'parole' ? 'Interrompre Stella' : phase === 'ecoute' ? 'J’ai fini de parler' : 'Parler'}
          >
            <span className="stv-ring" aria-hidden="true" />
            <span className="stv-core" aria-hidden="true" />
          </button>
          <p className="stv-phase" role="status" aria-live="polite">
            {phase === 'erreur' ? error : LABELS[phase]}
          </p>
          {heard && <p className="stv-heard">« {heard} »</p>}
          <p className="stv-hint">Échap pour quitter · touchez l’orbe pour l’interrompre</p>
          <button type="button" className="stv-close" onClick={close} aria-label="Fermer le mode vocal">
            ×
          </button>
        </div>
      )}
    </>
  );
}
