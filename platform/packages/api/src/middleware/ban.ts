import type { Request } from 'express';
import { getBackgroundResponseWorkerRecord } from '~/agents/responses/worker';

/**
 * STELLA tourne sur le PC de l'utilisateur : l'application de bureau, tous les comptes du poste et
 * les appareils de l'accès à distance (relayés en local) arrivent par l'adresse de bouclage.
 * Bannir cette adresse bloquerait tout le monde pour la faute d'un seul : seul le compte en cause
 * est banni.
 */
export function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  const address = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return address === '::1' || /^127(\.\d{1,3}){3}$/.test(address);
}

/** Only verified internal requests exempt shared transport addresses from IP bans. */
export function getBanIp(
  req: Pick<Request, 'ip'> & { _isAgentTrigger?: boolean },
): string | undefined {
  if (req._isAgentTrigger === true || getBackgroundResponseWorkerRecord(req) != null) {
    return undefined;
  }
  return isLoopbackAddress(req.ip) ? undefined : req.ip;
}
