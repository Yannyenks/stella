import { useEffect, useState } from 'react';
import { request, SystemRoles } from 'librechat-data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { useLiveChannel } from './live';
import './constellation.css';

type Validation = { approve: boolean; source: 'clavier' | 'voix' };
type Permission = { id: string };

const visible = (el: Element) => {
  const r = (el as HTMLElement).getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const label = (b: HTMLButtonElement) => (b.textContent ?? '').replace(/\s+/g, ' ').trim();

/**
 * Valider sans souris : Ctrl+Alt+Entrée / Ctrl+Alt+Retour arrière (captées par stella-core, même
 * quand STELLA n'est pas au premier plan) ou « autoriser » / « refuser » à la voix.
 * On répond exactement comme un clic : on choisit la décision sur la validation affichée, puis on
 * la soumet. S'il y en a plusieurs, rien n'est fait (on ne devine jamais).
 */
export default function ValidationBridge() {
  const { user } = useAuthContext();
  const admin = user?.role === SystemRoles.ADMIN;
  return admin ? <Bridge /> : null;
}

function Bridge() {
  useLiveChannel();
  const localize = useLocalize();
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const labels = {
      approve: localize('com_ui_approve'),
      reject: localize('com_ui_reject'),
      submit: localize('com_ui_submit'),
      continue: localize('com_ui_continue'),
    };

    /** Approbation d'outil de la conversation : choix de la décision, puis « Soumettre » / « Continuer ». */
    async function answerToolApproval(approve: boolean): Promise<'done' | 'many' | 'none'> {
      const cards = [...document.querySelectorAll('[data-testid="tool-approval"]')].filter(
        (c) => visible(c) && [...c.querySelectorAll('button')].some((b) => !b.disabled && b.hasAttribute('aria-pressed')),
      );
      if (cards.length === 0) return 'none';
      if (cards.length > 1) return 'many';
      const card = cards[0];
      const wanted = approve ? labels.approve : labels.reject;
      const decision = [...card.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((b) => label(b) === wanted);
      if (!decision || decision.disabled) return 'none';
      if (decision.getAttribute('aria-pressed') !== 'true') decision.click();
      await nextFrame();
      // Le bouton d'envoi est dans la carte (fil) ou dans le panneau qui la contient (zone de saisie).
      let scope: Element | null = card;
      for (let depth = 0; scope && depth < 8; depth++, scope = scope.parentElement) {
        const submit = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
          (b) => !b.disabled && visible(b) && (label(b).startsWith(labels.submit) || label(b) === labels.continue),
        );
        if (submit) {
          submit.click();
          return 'done';
        }
      }
      return 'none';
    }

    /** Carte d'accord de l'arbitre (en haut à droite) : réponse directe s'il n'y en a qu'une. */
    async function answerPermission(approve: boolean): Promise<'done' | 'many' | 'none'> {
      const pending = (await request.get('/api/stella/constellation/permissions')) as Permission[];
      if (pending.length === 0) return 'none';
      if (pending.length > 1) return 'many';
      await request.post(`/api/stella/constellation/permissions/${encodeURIComponent(pending[0].id)}`, { approve });
      return 'done';
    }

    const onValidation = async (event: Event) => {
      const { approve, source } = (event as CustomEvent<Validation>).detail;
      const how = source === 'voix' ? 'à la voix' : 'au clavier';
      try {
        let result = await answerToolApproval(approve);
        if (result === 'none') result = await answerPermission(approve);
        if (result === 'done') setToast({ text: `${approve ? 'Autorisé' : 'Refusé'} ${how}`, ok: approve });
        else if (result === 'many') setToast({ text: 'Plusieurs validations en attente : choisissez à l’écran', ok: false });
        else setToast({ text: 'Aucune validation en attente', ok: false });
      } catch {
        setToast({ text: 'Validation impossible : réessayez à l’écran', ok: false });
      }
    };
    window.addEventListener('stella-validation', onValidation);
    return () => window.removeEventListener('stella-validation', onValidation);
  }, [localize]);

  if (!toast) return null;
  return (
    <div className={`cst-validation-toast${toast.ok ? ' is-ok' : ''}`} role="status" aria-live="assertive">
      {toast.text}
    </div>
  );
}
