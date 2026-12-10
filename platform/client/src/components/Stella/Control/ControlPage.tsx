import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { FormEvent } from 'react';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useDocumentTitle } from '~/hooks';
import {
  useControlState,
  useScreenFrame,
  useControlAccess,
  useControlCommand,
} from './useStellaControl';
import type { ControlAccess, ControlMode, ControlState, MissionStep } from './useStellaControl';
import GuardSettings from './GuardSettings';
import RemoteAccess from './RemoteAccess';
import DirectMode from './DirectMode';
import './control.css';

const STATUS: Record<ControlMode, string> = {
  idle: 'En attente',
  active: 'En action',
  paused: 'En pause',
  stopped: 'Vous avez la main',
};

const PILL: Record<ControlMode, string> = {
  idle: 'Stella attend une tâche',
  active: 'Stella contrôle votre ordinateur',
  paused: 'Stella est en pause',
  stopped: 'Vous avez la main',
};

const ACTION_STATUS = {
  en_cours: 'En cours',
  reussie: 'Réussie',
  echouee: 'Échouée',
  refusee: 'Refusée',
} as const;

const STEP_STATUS: Record<MissionStep['status'], string> = {
  planifiee: 'Planifiée',
  en_cours: 'En cours',
  bloquee: 'Bloquée',
  reussie: 'Réussie',
  echouee: 'Échouée',
  annulee: 'Annulée',
};

const ACCESS: Array<{ key: ControlAccess; title: string; hint: string }> = [
  { key: 'fichiers', title: 'Fichiers', hint: "Dossier de travail de Stella" },
  { key: 'bureau', title: 'Écran, souris et clavier', hint: 'Applications ouvertes sur ce poste' },
  { key: 'navigateur', title: 'Navigateur', hint: 'Pages que Stella ouvre pour vous' },
  { key: 'terminal', title: 'Terminal et code', hint: 'Commandes et scripts' },
];

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function Wallpaper() {
  return (
    <svg className="stc-wall" viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <rect width="160" height="100" fill="rgb(var(--stc-soft))" />
      <path d="M0 70C40 52 70 80 110 60S160 40 160 40V100H0Z" fill="rgb(var(--stc-halo) / 0.35)" />
      <path d="M0 88C50 72 90 98 160 70V100H0Z" fill="rgb(var(--stc-vio) / 0.25)" />
    </svg>
  );
}

function Plan({ mission }: { mission: ControlState['mission'] }) {
  if (!mission) {
    return (
      <div className="stc-plan">
        <h3>Plan d'action</h3>
        <p>
          Aucune mission en cours. Décrivez une tâche ci-dessous : Stella établit un plan, puis agit
          étape par étape sous vos yeux.
        </p>
      </div>
    );
  }
  const steps = mission.steps;
  const current = steps.findIndex((s) => s.status !== 'reussie');
  return (
    <div className="stc-plan">
      <h3>
        Plan d'action
        <small>
          {current < 0 ? `${steps.length} étapes terminées` : `Étape ${current + 1} sur ${steps.length}`}
        </small>
      </h3>
      <p>{mission.objective}</p>
      <ol>
        {steps.map((step) => {
          const done = step.status === 'reussie';
          const now = step.status === 'en_cours';
          const bad = ['bloquee', 'echouee'].includes(step.status);
          return (
            <li
              key={step.id}
              className={done ? 'is-done' : now ? 'is-now' : bad ? 'is-bad' : undefined}
            >
              <i aria-hidden="true">{done ? '✓' : step.position}</i>
              <span>{step.title}</span>
              {(now || bad) && <em>{STEP_STATUS[step.status]}</em>}
              <span className="sr-only">{STEP_STATUS[step.status]}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export default function ControlPage() {
  useDocumentTitle('Mode contrôle | STELLA');
  const isSmallScreen = useDrawerViewport();
  const [live, setLive] = useState(true);
  const [message, setMessage] = useState('');
  const { data: state, isError } = useControlState({ fast: true });
  const command = useControlCommand();
  const access = useControlAccess();
  const screen = useScreenFrame(live);
  const mode: ControlMode = state?.mode ?? 'idle';
  // Seule la fenêtre de l'agent est montrée : jamais une copie de STELLA elle-même.
  const frame = screen.data?.source === 'agent' ? screen.data : undefined;
  const noWindow = screen.data?.source === 'none';

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (mode === 'active' || mode === 'paused')) {
        command.mutate('takeover');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, command]);

  const progress = useMemo(() => {
    const steps = state?.mission?.steps ?? [];
    if (!steps.length) return 0;
    return (steps.filter((s) => s.status === 'reussie').length / steps.length) * 100;
  }, [state?.mission]);

  // Tout reste dans la fenêtre STELLA : aucune nouvelle fenêtre ne s'ouvre.
  const navigate = useNavigate();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = message.trim();
    if (!text) return;
    const params = new URLSearchParams({ prompt: text, submit: 'true', spec: 'stella' });
    navigate(`/c/new?${params.toString()}`);
    setMessage('');
  };

  const pillClass = `stc-pill is-${mode}`;
  const current = state?.current;
  const subtitle =
    mode === 'active' && current
      ? current.label
      : mode === 'stopped'
        ? 'Stella attend que vous lui rendiez la main'
        : 'Assistante IA de votre poste';

  return (
    <div className="stc">
      <header className="stc-wrap stc-top">
        {isSmallScreen && <OpenSidebar />}
        <div>
          <h1>Mode contrôle</h1>
          <p>
            Stella travaille en parallèle, sur ses propres écrans invisibles : vous gardez votre souris et
            votre clavier. Validez sans quitter ce que vous faites avec Ctrl+Alt+Entrée (autoriser) ou
            Ctrl+Alt+Retour arrière (refuser), ou à la voix. Tout arrêter : Ctrl+Alt+Échap.
          </p>
        </div>
      </header>

      <div className="stc-wrap">
        <DirectMode />
      </div>
      <main className="stc-wrap stc-app">
        <section
          className={`stc-monitor${mode === 'active' ? ' is-live' : ''}`}
          aria-label="Votre écran"
        >
          <div className="stc-desk">
            {frame ? (
              <img className="stc-shot" src={frame.image} alt={`Fenêtre sur laquelle Stella travaille : ${frame.title ?? ''}`} />
            ) : (
              <>
                <Wallpaper />
                <div className="stc-empty">
                  <div>
                    <strong>
                      {!live ? 'Vue en direct coupée' : noWindow ? 'Stella travaille sans fenêtre pour l’instant' : 'Connexion…'}
                    </strong>
                    {screen.isError
                      ? "La vue en direct n'est pas disponible sur ce poste. Le journal ci-dessous trace toujours chaque action."
                      : !live
                        ? 'Activez la vue en direct pour voir ce que fait Stella.'
                        : noWindow
                          ? 'Fichiers, terminal, recherche : chaque action s’affiche dans le journal. Dès que Stella ouvre une fenêtre, elle apparaît ici, sans toucher à votre écran.'
                          : 'La première image arrive dans un instant.'}
                  </div>
                </div>
              </>
            )}
            <div className={pillClass} role="status">
              <i className="stc-dot" aria-hidden="true" />
              <span className="stc-pill-text">{PILL[mode]}</span>
              {(mode === 'active' || mode === 'paused') && (
                <>
                  <button type="button" onClick={() => command.mutate(mode === 'paused' ? 'resume' : 'pause')}>
                    {mode === 'paused' ? 'Reprendre' : 'Pause'}
                  </button>
                  <button type="button" className="is-main" onClick={() => command.mutate('takeover')}>
                    Reprendre la main<span className="stc-lbl">&nbsp;(Ctrl+Alt+Échap)</span>
                  </button>
                </>
              )}
              {mode === 'stopped' && (
                <button type="button" className="is-main" onClick={() => command.mutate('handback')}>
                  Rendre la main à Stella
                </button>
              )}
            </div>
            {frame && frame.cursor.x >= 0 && mode === 'active' && (
              <div
                className="stc-cur"
                style={{
                  left: `${(frame.cursor.x / frame.screenWidth) * 100}%`,
                  top: `${(frame.cursor.y / frame.screenHeight) * 100}%`,
                }}
                aria-hidden="true"
              >
                <svg viewBox="0 0 24 24">
                  <path
                    d="M4 2l16 9-7 2-3 7z"
                    fill="rgb(var(--stc-vio))"
                    stroke="#fff"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                  />
                </svg>
                <b>Stella</b>
              </div>
            )}
          </div>
          <div className="stc-under">
            <label>
              <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
              Vue en direct
            </label>
            <span>
              {frame
                ? `${frame.title || frame.app || 'Fenêtre de Stella'} · ${frame.invisible ? 'écran invisible' : 'votre écran'}`
                : 'Fenêtre de Stella'}
            </span>
          </div>
        </section>

        <aside className="stc-side" aria-label="Assistant Stella">
          <div className="stc-sh">
            <span className="stc-mk">
              <img src="/assets/logo.svg" alt="" />
            </span>
            <div>
              <h2>Stella</h2>
              <p>{subtitle}</p>
            </div>
            <span className="stc-chip">{isError ? 'Hors ligne' : STATUS[mode]}</span>
          </div>
          <div className="stc-prog" aria-hidden="true">
            <i style={{ width: `${progress}%` }} />
          </div>

          {current && (
            <div className="stc-now" aria-live="polite">
              {current.label}
              {current.detail && <small>{current.detail}</small>}
            </div>
          )}

          <Plan mission={state?.mission ?? null} />

          {mode === 'stopped' && (
            <div className="stc-ask" role="alertdialog" aria-labelledby="stc-ask-title">
              <h3 id="stc-ask-title">Vous avez repris la main</h3>
              <p>
                Stella n'agit plus sur votre ordinateur. Rendez-lui la main quand vous voulez qu'elle
                continue.
              </p>
              <div>
                <button type="button" className="is-yes" onClick={() => command.mutate('handback')}>
                  Rendre la main à Stella
                </button>
              </div>
            </div>
          )}
          {mode !== 'stopped' && state?.conversationId && (
            <div className="stc-ask">
              <h3>Votre accord reste nécessaire</h3>
              <p>
                Stella demande toujours votre accord avant d'envoyer, de payer ou de supprimer. Les
                demandes s'affichent dans la conversation.
              </p>
              <div>
                <Link className="is-yes" to={`/c/${state.conversationId}`}>
                  Ouvrir la conversation
                </Link>
              </div>
            </div>
          )}

          <form className="stc-comp" onSubmit={submit}>
            <input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              autoComplete="off"
              placeholder="Demandez quelque chose à Stella…"
              aria-label="Message à Stella"
            />
            <button type="submit" aria-label="Envoyer" disabled={!message.trim()}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round">
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </button>
          </form>
        </aside>
      </main>

      <section className="stc-wrap stc-low">
        <div className="stc-box">
          <h2>Ce que Stella peut toucher</h2>
          <p>Accès accordés sur ce poste. Vous pouvez les retirer à tout moment.</p>
          <div className="stc-perm">
            {ACCESS.map(({ key, title, hint }) => (
              <label key={key}>
                <span>
                  {title}
                  <small>{hint}</small>
                </span>
                <input
                  type="checkbox"
                  className="stc-sw"
                  checked={state?.access?.[key] ?? true}
                  disabled={!state}
                  onChange={(e) => access.mutate({ [key]: e.target.checked })}
                />
              </label>
            ))}
            <label className="is-locked">
              <span>
                Envoi, paiement, suppression
                <small>Votre accord à chaque fois</small>
              </span>
              <em>Toujours demander</em>
            </label>
            <label className="is-locked">
              <span>
                Mots de passe, clés et fichiers .env
                <small>Jamais accessibles à Stella, sauf si vous les lui confiez vous-même</small>
              </span>
              <em>Bloqué</em>
            </label>
          </div>
        </div>
        <div className="stc-box">
          <h2>Journal des actions</h2>
          <p>Chaque clic, chaque saisie et chaque commande de Stella est tracé.</p>
          <ol className="stc-log">
            {state?.log?.length ? (
              state.log.map((action) => (
                <li key={action.id}>
                  <time dateTime={action.at}>{time(action.at)}</time>
                  <span>
                    {action.label}
                    {action.detail && <small>{action.detail}</small>}
                  </span>
                  <span className={`stc-st is-${action.status}`}>{ACTION_STATUS[action.status]}</span>
                </li>
              ))
            ) : (
              <li>
                <span className="stc-none" style={{ gridColumn: '1 / -1' }}>
                  Aucune action pour l'instant.
                </span>
              </li>
            )}
          </ol>
        </div>
      </section>
      <GuardSettings />
      <RemoteAccess />
    </div>
  );
}
