import { useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request, SystemRoles } from 'librechat-data-provider';
import { useAuthContext } from '~/hooks';

type Scope = 'folder' | 'app' | 'site' | 'operation';
type Level = 'allow' | 'ask' | 'deny';
type Policy = { id: string; scope: { kind: Scope; value: string }; level: Level };

const SCOPES: Record<Scope, { title: string; example: string }> = {
  folder: { title: 'Dossier', example: 'C:\\Users\\vous\\Compta' },
  app: { title: 'Application', example: 'outlook.exe' },
  site: { title: 'Site web', example: 'banque.example' },
  operation: { title: 'Type d’action', example: 'send_mail' },
};
const LEVELS: Record<Level, string> = { allow: 'Autoriser', ask: 'Toujours demander', deny: 'Toujours refuser' };

const errorText = (error: unknown) =>
  (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? (error as Error)?.message ?? 'Erreur';

/** Règles durables de l'arbitre et coffre des identifiants (réservés à l'administrateur du poste). */
export default function GuardSettings() {
  const queryClient = useQueryClient();
  // Rendre le poste plus prudent : tout le monde. L'assouplir (autoriser, supprimer) : l'administrateur.
  const { user } = useAuthContext();
  const admin = user?.role === SystemRoles.ADMIN;
  const policies = useQuery<Policy[]>({
    queryKey: ['stella', 'policies'],
    queryFn: () => request.get<Policy[]>('/api/stella/constellation/policies'),
    retry: false,
  });
  const vault = useQuery<string[]>({
    queryKey: ['stella', 'vault'],
    queryFn: () => request.get<string[]>('/api/stella/constellation/vault'),
    retry: false,
  });
  const setPolicies = (data: Policy[]) => queryClient.setQueryData(['stella', 'policies'], data);
  const setVault = (data: string[]) => queryClient.setQueryData(['stella', 'vault'], data);

  const addPolicy = useMutation({
    mutationFn: (body: { kind: Scope; value: string; level: Level }) =>
      request.post('/api/stella/constellation/policies', body) as Promise<Policy[]>,
    onSuccess: setPolicies,
  });
  const removePolicy = useMutation({
    mutationFn: (id: string) => request.delete(`/api/stella/constellation/policies/${encodeURIComponent(id)}`) as Promise<Policy[]>,
    onSuccess: setPolicies,
  });
  const putSecret = useMutation({
    mutationFn: (body: { name: string; secret: string }) => request.post('/api/stella/constellation/vault', body) as Promise<string[]>,
    onSuccess: setVault,
  });
  const deleteSecret = useMutation({
    mutationFn: (name: string) => request.delete(`/api/stella/constellation/vault/${encodeURIComponent(name)}`) as Promise<string[]>,
    onSuccess: setVault,
  });

  const [kind, setKind] = useState<Scope>('app');
  const [value, setValue] = useState('');
  const [level, setLevel] = useState<Level>('ask');
  const [name, setName] = useState('');
  const [secret, setSecret] = useState('');

  if (policies.isError && vault.isError) return null; // poste d'un autre administrateur ou arbitre absent

  const submitPolicy = (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    addPolicy.mutate({ kind, value: value.trim(), level }, { onSuccess: () => setValue('') });
  };
  const submitSecret = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !secret) return;
    // Le champ est vidé aussitôt : la valeur ne reste ni à l'écran ni dans l'état de la page.
    putSecret.mutate({ name: name.trim(), secret }, { onSuccess: () => setName('') });
    setSecret('');
  };

  return (
    <section className="stc-wrap stc-low">
      <div className="stc-box">
        <h2>Règles</h2>
        <p>
          Les règles s’appliquent à tous les agents de ce poste, même après redémarrage. « Toujours refuser » l’emporte sur tout, même sur un accord.
          {!admin && ' Vous pouvez ajouter des règles de prudence ; les assouplir revient à l’administrateur.'}
        </p>
        <form className="stc-form" onSubmit={submitPolicy}>
          <select value={kind} onChange={(e) => setKind(e.target.value as Scope)} aria-label="Portée de la règle">
            {Object.entries(SCOPES).map(([k, s]) => (
              <option key={k} value={k}>
                {s.title}
              </option>
            ))}
          </select>
          <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={SCOPES[kind].example} aria-label="Valeur" maxLength={300} />
          <select value={level} onChange={(e) => setLevel(e.target.value as Level)} aria-label="Niveau">
            {Object.entries(LEVELS)
              .filter(([k]) => admin || k !== 'allow')
              .map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          <button type="submit" disabled={!value.trim() || addPolicy.isLoading}>
            Ajouter
          </button>
        </form>
        {addPolicy.isError && <p className="stc-err">{errorText(addPolicy.error)}</p>}
        <ul className="stc-rules">
          {policies.data?.length ? (
            policies.data.map((p) => (
              <li key={p.id}>
                <span>
                  <small>{SCOPES[p.scope.kind]?.title ?? p.scope.kind}</small>
                  {p.scope.value}
                </span>
                <em className={`is-${p.level}`}>{LEVELS[p.level]}</em>
                {admin && (
                  <button type="button" onClick={() => removePolicy.mutate(p.id)} aria-label={`Supprimer la règle ${p.scope.value}`}>
                    Supprimer
                  </button>
                )}
              </li>
            ))
          ) : (
            <li className="stc-none">{policies.isError ? 'Arbitre stella-core indisponible.' : 'Aucune règle : les réglages par défaut s’appliquent.'}</li>
          )}
        </ul>
      </div>

      <div className="stc-box">
        <h2>Coffre</h2>
        <p>
          Votre coffre personnel : les identifiants que vous confiez à Stella sont gardés par Windows, et aucun autre utilisateur ne les voit. Les agents ne voient que leur nom : Stella les saisit pour eux, après votre accord, sans
          jamais les afficher.
        </p>
        <form className="stc-form" onSubmit={submitSecret} autoComplete="off">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nom (ex. banque-pro)" aria-label="Nom de l’entrée" maxLength={200} />
          <input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="Mot de passe"
            aria-label="Mot de passe"
            autoComplete="new-password"
          />
          <button type="submit" disabled={!name.trim() || !secret || putSecret.isLoading}>
            Confier
          </button>
        </form>
        {putSecret.isError && <p className="stc-err">{errorText(putSecret.error)}</p>}
        <ul className="stc-rules">
          {vault.data?.length ? (
            vault.data.map((entry) => (
              <li key={entry}>
                <span>
                  {entry}
                  <small>••••••••</small>
                </span>
                <button type="button" onClick={() => deleteSecret.mutate(entry)} aria-label={`Retirer ${entry} du coffre`}>
                  Retirer
                </button>
              </li>
            ))
          ) : (
            <li className="stc-none">{vault.isError ? 'Coffre indisponible sur ce poste.' : 'Le coffre est vide.'}</li>
          )}
        </ul>
      </div>
    </section>
  );
}
