import { Link, useLocation } from 'react-router-dom';
import { useControlState, useControlCommand } from './useStellaControl';
import './control.css';

/**
 * Pastille visible sur toutes les pages quand Stella a la main sur l'ordinateur (ou que
 * l'utilisateur vient de la reprendre) : pause, reprise de la main, accès au mode contrôle.
 */
export default function ControlPill() {
  const { pathname } = useLocation();
  const { data } = useControlState();
  const command = useControlCommand();
  const mode = data?.mode ?? 'idle';
  if (mode === 'idle' || pathname.startsWith('/controle')) return null;

  const text = {
    active: 'Stella contrôle votre ordinateur',
    paused: 'Stella est en pause',
    stopped: 'Vous avez la main',
  }[mode];

  return (
    <div className="stc-pill-host">
      <div className={`stc-pill is-fixed is-${mode}`} role="status">
        <i className="stc-dot" aria-hidden="true" />
        <span className="stc-pill-text">{text}</span>
        <Link to="/controle">Voir</Link>
        {mode !== 'stopped' ? (
          <>
            <button type="button" onClick={() => command.mutate(mode === 'paused' ? 'resume' : 'pause')}>
              {mode === 'paused' ? 'Reprendre' : 'Pause'}
            </button>
            <button type="button" className="is-main" onClick={() => command.mutate('takeover')}>
              Reprendre la main<span className="stc-lbl">&nbsp;(Ctrl+Alt+Échap)</span>
            </button>
          </>
        ) : (
          <button type="button" className="is-main" onClick={() => command.mutate('handback')}>
            Rendre la main à Stella
          </button>
        )}
      </div>
    </div>
  );
}
