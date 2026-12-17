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
const END_SILENCE_MS = 750;
const MAX_TURN_MS = 30_000;
const NO_SPEECH_MS = 12_000;

type ListenMode = 'navigateur' | 'pc';
type VoiceChoice = 'stella' | 'rapide';

/** Reconnaissance vocale du navigateur (Edge, Chrome) : transcription en direct, instantanée. */
type BrowserRecognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onspeechstart: (() => void) | null;
};

function browserRecognition(): (new () => BrowserRecognition) | null {
  if (typeof window === 'undefined') return null;
  // L'application de bureau (Electron) n'a pas de service de reconnaissance : écoute sur le PC.
  if (/Electron/i.test(navigator.userAgent)) return null;
  const w = window as unknown as { SpeechRecognition?: new () => BrowserRecognition; webkitSpeechRecognition?: new () => BrowserRecognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function browserVoiceAvailable() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

/** Meilleure voix française du navigateur : voix « naturelles » (Edge) en priorité. */
function frenchVoice(): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith('fr'));
  return (
    voices.find((v) => /natural|neural|online/i.test(v.name) && /fr-FR/i.test(v.lang)) ??
    voices.find((v) => /natural|neural|online/i.test(v.name)) ??
    voices.find((v) => /fr-FR/i.test(v.lang)) ??
    voices[0] ??
    null
  );
}

function speakWithBrowser(text: string) {
  return new Promise<void>((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'fr-FR';
    u.rate = 1.05;
    const voice = frenchVoice();
    if (voice) u.voice = voice;
    u.onend = () => resolve();
    u.onerror = () => resolve();
    window.speechSynthesis.speak(u);
  });
}

function readPref(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* préférence non conservée : sans conséquence */
  }
}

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

  const [listenMode, setListenMode] = useState<ListenMode>(() => readPref('stella-ecoute', 'pc') as ListenMode);
  const [voiceMode, setVoiceMode] = useState<VoiceChoice>(() => readPref('stella-voix', 'stella') as VoiceChoice);
  const voiceRef = useRef<VoiceChoice>(voiceMode);
  voiceRef.current = voiceMode;
  const recognition = useRef<BrowserRecognition | null>(null);

  const stopAudio = () => {
    audio.current?.pause();
    if (audio.current?.src) URL.revokeObjectURL(audio.current.src);
    audio.current = null;
    if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel();
  };

  const close = useCallback(() => {
    active.current = false;
    waitingReply.current = false;
    if (recorder.current?.state === 'recording') recorder.current.stop();
    recognition.current?.abort();
    recognition.current = null;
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

  /**
   * Lecture au fil de la réponse : chaque phrase terminée est envoyée à la voix dès qu'elle est
   * écrite (la voix prépare les suivantes pendant que Stella parle), sans attendre la fin de la
   * réponse. Quand tout est dit, Stella écoute de nouveau. Toucher l'orbe interrompt tout.
   */
  const queue = useRef<Promise<ArrayBuffer | string | null>[]>([]);
  const consumed = useRef(0);
  const playing = useRef(false);
  const replyDone = useRef(false);

  /** Voix de Stella (serveur, timbre de la référence) ou voix rapide du navigateur (immédiate). */
  const synth = (chunk: string): Promise<ArrayBuffer | string | null> => {
    if (voiceRef.current === 'rapide' && browserVoiceAvailable()) return Promise.resolve(chunk);
    const form = new FormData();
    form.append('input', chunk);
    form.append('voice', 'stella');
    return dataService.textToSpeech(form).catch(() => null);
  };

  const pump = useCallback(async () => {
    const turn = speakTurn.current;
    const still = () => active.current && speakTurn.current === turn;
    if (playing.current) return;
    if (!queue.current.length) {
      if (replyDone.current && still()) listenRef.current();
      return;
    }
    playing.current = true;
    setPhase('parole');
    const data = await queue.current.shift();
    if (typeof data === 'string' && still()) {
      await speakWithBrowser(data);
    } else if (data && still()) {
      await new Promise<void>((resolve) => {
        const player = new Audio(URL.createObjectURL(new Blob([data], { type: 'audio/mpeg' })));
        audio.current = player;
        player.onended = () => resolve();
        player.onerror = () => resolve();
        player.onpause = () => resolve();
        player.play().catch(() => resolve());
      });
      stopAudio();
    }
    playing.current = false;
    if (still()) pump();
  }, []);

  /** Envoie à la voix les phrases terminées de la réponse ; `final` : tout le reste aussi. */
  const feed = useCallback(
    (text: string, final: boolean) => {
      if (!active.current) return;
      let fresh = text.slice(consumed.current);
      // Bloc de code ouvert : rien n'est lu au-delà ; un bloc fermé est remplacé par une mention.
      const fence = fresh.lastIndexOf('```');
      if (!final && (fresh.match(/```/g)?.length ?? 0) % 2 === 1) fresh = fresh.slice(0, fence);
      let cut = fresh.length;
      if (!final) {
        const ends = [...fresh.matchAll(/[.!?…:](["»”)]?)(\s|$)/g)];
        const last = ends.at(-1);
        cut = last ? last.index + last[0].length : 0;
        if (cut === 0) return;
      }
      consumed.current += cut;
      const spoken = fresh.slice(0, cut).replace(/```[\s\S]*?```/g, ' (code affiché à l’écran) ');
      for (const chunk of toChunks(spoken)) queue.current.push(synth(chunk));
      if (final) replyDone.current = true;
      pump();
    },
    [pump],
  );

  /** Écoute une phrase : s'arrête après un court silence, transcrit, envoie. */
  /** Envoie la phrase entendue à Stella ; la lecture de la réponse repart de zéro. */
  const send = useCallback(
    (said: string) => {
      setHeard(said);
      setPhase('reflexion');
      speakTurn.current++;
      queue.current = [];
      consumed.current = 0;
      replyDone.current = false;
      waitingReply.current = true;
      sawSubmitting.current = false;
      ask({ text: said });
    },
    [ask],
  );

  const listenModeRef = useRef(listenMode);
  listenModeRef.current = listenMode;

  /**
   * Écoute du navigateur : les mots s'affichent pendant qu'on parle, la phrase est prête dès qu'on
   * s'arrête. En cas d'échec (réseau, service indisponible), l'écoute sur le PC prend le relais.
   */
  const listenWithBrowser = useCallback(
    (Recognition: new () => BrowserRecognition) => {
      const rec = new Recognition();
      recognition.current = rec;
      rec.lang = 'fr-FR';
      rec.interimResults = true;
      rec.continuous = false;
      let finalText = '';
      let fallback = false;
      rec.onspeechstart = () => setLevel(0.6);
      rec.onresult = (e) => {
        let interim = '';
        finalText = '';
        for (let i = 0; i < e.results.length; i++) {
          const part = e.results[i][0].transcript;
          if (e.results[i].isFinal) finalText += part;
          else interim += part;
        }
        setHeard((finalText + interim).trim());
        setLevel(0.3 + Math.random() * 0.5);
      };
      rec.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          fail('Micro inaccessible : autorisez-le dans le navigateur (icône du cadenas).');
        } else if (e.error === 'network' || e.error === 'language-not-supported') {
          fallback = true; // service du navigateur indisponible : écoute sur le PC
        }
      };
      rec.onend = () => {
        recognition.current = null;
        setLevel(0);
        if (!active.current) return;
        const said = finalText.trim();
        if (said) return send(said);
        if (fallback) {
          listenModeRef.current = 'pc';
          setListenMode('pc');
          return listenRef.current();
        }
        setPhase('pret'); // personne n'a parlé : l'orbe attend un toucher
      };
      rec.start();
    },
    [fail, send],
  );

  const listen = useCallback(async () => {
    if (!active.current) return;
    setError('');
    setPhase('ecoute');
    const Recognition = listenModeRef.current === 'navigateur' ? browserRecognition() : null;
    if (Recognition) return listenWithBrowser(Recognition);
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
        send(said);
      } catch {
        fail('Transcription impossible : la voix de STELLA est-elle démarrée ?');
      }
    };
    rec.start(250);
  }, [send, fail, listenWithBrowser]);
  listenRef.current = listen;

  /** Dernière réponse de Stella (texte affiché), pendant qu'elle s'écrit ou une fois finie. */
  const latestReply = useCallback(() => {
    const messages = getMessages() ?? [];
    const last = [...messages].reverse().find((m) => !m.isCreatedByUser);
    return replyText(last as { text?: string; content?: unknown[] });
  }, [getMessages]);

  // Pendant l'écriture : les phrases terminées partent à la voix toutes les 250 ms.
  useEffect(() => {
    if (!open || !isSubmitting || !waitingReply.current) return;
    sawSubmitting.current = true;
    const timer = window.setInterval(() => feed(latestReply(), false), 250);
    return () => window.clearInterval(timer);
  }, [open, isSubmitting, feed, latestReply]);

  // Fin de la réponse : le reste est lu, puis Stella écoute de nouveau.
  useEffect(() => {
    if (!waitingReply.current || isSubmitting || !sawSubmitting.current) return;
    waitingReply.current = false;
    feed(latestReply(), true);
  }, [isSubmitting, feed, latestReply]);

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
      queue.current = [];
      waitingReply.current = false;
      stopAudio();
      return listen();
    }
    if (phase === 'ecoute') {
      if (recorder.current?.state === 'recording') recorder.current.stop();
      recognition.current?.stop();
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
          <div className="stv-options" role="group" aria-label="Réglages de la voix">
            {browserRecognition() && (
              <button
                type="button"
                className={listenMode === 'navigateur' ? 'is-on' : ''}
                onClick={() => {
                  const next: ListenMode = listenMode === 'navigateur' ? 'pc' : 'navigateur';
                  setListenMode(next);
                  writePref('stella-ecoute', next);
                }}
                title="Écoute du navigateur : instantanée et précise (votre voix passe par le service du navigateur). Sinon, écoute sur le PC (hors ligne, plus lente)."
              >
                Écoute : {listenMode === 'navigateur' ? 'instantanée' : 'sur le PC'}
              </button>
            )}
            {browserVoiceAvailable() && (
              <button
                type="button"
                className={voiceMode === 'rapide' ? 'is-on' : ''}
                onClick={() => {
                  const next: VoiceChoice = voiceMode === 'stella' ? 'rapide' : 'stella';
                  setVoiceMode(next);
                  writePref('stella-voix', next);
                }}
                title="Voix de Stella (votre enregistrement, un peu plus lente) ou voix rapide du navigateur (immédiate)."
              >
                Voix : {voiceMode === 'stella' ? 'Stella' : 'rapide'}
              </button>
            )}
          </div>
          <p className="stv-hint">Échap pour quitter · touchez l’orbe pour l’interrompre</p>
          <button type="button" className="stv-close" onClick={close} aria-label="Fermer le mode vocal">
            ×
          </button>
        </div>
      )}
    </>
  );
}
