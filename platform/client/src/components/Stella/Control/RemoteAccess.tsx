import { useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';

type Device = { id: string; name: string; created: string; expires: string; revoked: boolean; lastSeen?: string };
type Status = { enabled: boolean; port: number; addresses: string[]; devices: Device[]; pairing: boolean };
type Pairing = { id: string; name: string; code: string; link: string; qr: string; expiresInMinutes: number; address: string };

const date = (iso?: string) => (iso ? new Date(iso).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const errorText = (error: unknown) =>
  (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? (error as Error)?.message ?? 'Erreur';

/** Accès à distance chiffré (mTLS) : activer, appairer un téléphone par QR code, révoquer. */
export default function RemoteAccess() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const status = useQuery<Status>({
    queryKey: ['stella', 'remote'],
    queryFn: () => request.get<Status>('/api/stella/remote'),
    retry: false,
  });
  const set = (data: Status) => queryClient.setQueryData(['stella', 'remote'], data);
  const toggle = useMutation({ mutationFn: (enabled: boolean) => request.post('/api/stella/remote', { enabled }) as Promise<Status>, onSuccess: set });
  const pair = useMutation({
    mutationFn: (deviceName: string) => request.post('/api/stella/remote/pair', { name: deviceName }) as Promise<Pairing>,
    onSuccess: (p) => {
      setPairing(p);
      setName('');
      queryClient.invalidateQueries(['stella', 'remote']);
    },
  });
  const revoke = useMutation({ mutationFn: (id: string) => request.delete(`/api/stella/remote/devices/${encodeURIComponent(id)}`) as Promise<Status>, onSuccess: set });

  if (status.isError || !status.data) return null;
  const s = status.data;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    pair.mutate(name.trim() || 'Téléphone');
  };

  return (
    <section className="stc-wrap stc-low">
      <div className="stc-box">
        <h2>Accès à distance</h2>
        <p>
          Suivez et contrôlez vos agents depuis votre téléphone, sur le réseau de la maison ou du bureau. La connexion est chiffrée dans les deux sens : seuls les appareils
          que vous appairez ici peuvent se connecter, et votre compte STELLA reste demandé.
        </p>
        <div className="stc-perm">
          <label>
            <span>
              Accès à distance
              <small>{s.enabled ? s.addresses.join(' · ') || `Port ${s.port}` : 'Désactivé : STELLA n’est joignable que depuis ce PC'}</small>
            </span>
            <input type="checkbox" className="stc-sw" checked={s.enabled} disabled={toggle.isLoading} onChange={(e) => toggle.mutate(e.target.checked)} />
          </label>
        </div>
        {toggle.isError && <p className="stc-err">{errorText(toggle.error)}</p>}

        {s.enabled && (
          <form className="stc-form" onSubmit={submit} style={{ marginTop: 12 }}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nom de l’appareil (ex. iPhone de Yannick)" aria-label="Nom de l’appareil" maxLength={60} />
            <button type="submit" disabled={pair.isLoading}>
              {pair.isLoading ? 'Préparation…' : 'Appairer un appareil'}
            </button>
          </form>
        )}
        {pair.isError && <p className="stc-err">{errorText(pair.error)}</p>}

        {pairing && (
          <div className="stc-pair" role="dialog" aria-label="Appairage">
            {/* SVG produit par le serveur (bibliothèque qrcode) : aucune donnée de l'utilisateur. */}
            <div className="stc-qr" dangerouslySetInnerHTML={{ __html: pairing.qr }} />
            <div>
              <strong>Scannez ce QR code avec « {pairing.name} »</strong>
              <ol>
                <li>Installez l’autorité de STELLA, puis le certificat de l’appareil (la page vous guide).</li>
                <li>
                  Code à saisir pendant l’installation : <code className="stc-code">{pairing.code}</code>
                </li>
                <li>
                  Ouvrez ensuite <code>{pairing.address}</code> sur l’appareil.
                </li>
              </ol>
              <small>Valable {pairing.expiresInMinutes} minutes. Le code ne sera plus affiché après fermeture.</small>
              <div className="cst-actions" style={{ marginTop: 8 }}>
                <button type="button" onClick={() => setPairing(null)}>
                  Terminé
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="stc-box">
        <h2>Appareils appairés</h2>
        <p>Retirez un appareil perdu ou que vous n’utilisez plus : il ne pourra plus se connecter, même avec son certificat.</p>
        <ul className="stc-rules">
          {s.devices.length ? (
            s.devices.map((d) => (
              <li key={d.id}>
                <span>
                  {d.name}
                  <small>
                    Appairé le {date(d.created)} · dernière connexion {date(d.lastSeen)} · expire le {date(d.expires)}
                  </small>
                </span>
                {d.revoked ? (
                  <em className="is-deny">Révoqué</em>
                ) : (
                  <button type="button" onClick={() => revoke.mutate(d.id)} aria-label={`Révoquer ${d.name}`}>
                    Révoquer
                  </button>
                )}
              </li>
            ))
          ) : (
            <li className="stc-none">Aucun appareil appairé.</li>
          )}
        </ul>
      </div>
    </section>
  );
}
