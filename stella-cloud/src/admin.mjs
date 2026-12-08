// Console d'administration de STELLA Cloud (Axe Holding).
//   node src/admin.mjs compte <email> [formule] [nom]   crée un compte et crédite le crédit inclus
//   node src/admin.mjs jeton <email> [libellé]          émet un jeton de licence (affiché une seule fois)
//   node src/admin.mjs crediter <email> <dollars> [référence]
//   node src/admin.mjs formule <email> <formule>
//   node src/admin.mjs solde <email>
//   node src/admin.mjs rapport [email]                  chiffre d'affaires IA, coût et marge par modèle
import { createBilling } from './billing.mjs';
import { getPlan } from './plans.mjs';

const [command, ...args] = process.argv.slice(2);
const billing = createBilling(process.env.STELLA_CLOUD_DB);
await billing.migrate();

async function idOf(email) {
  const { rows } = await billing.pool.query('SELECT id FROM accounts WHERE email = lower($1)', [email]);
  if (!rows[0]) throw new Error(`Compte introuvable : ${email}`);
  return Number(rows[0].id);
}
const usd = (micro) => `${(micro / 1e6).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} $`;

try {
  switch (command) {
    case 'compte': {
      const [email, plan = 'starter', name = ''] = args;
      const id = await billing.createAccount({ email, name, plan });
      const included = Math.round((getPlan(plan).includedCreditUsd ?? 0) * 1e6);
      if (included) await billing.credit(id, included, { kind: 'grant', reference: `inclus-${id}-${Date.now()}` });
      console.log(`Compte ${id} créé (${getPlan(plan).label}), crédit inclus : ${usd(included)}`);
      break;
    }
    case 'jeton':
      console.log(await billing.issueToken(await idOf(args[0]), args[1] ?? ''));
      break;
    case 'crediter': {
      const ok = await billing.credit(await idOf(args[0]), Math.round(Number(args[1]) * 1e6), { kind: 'purchase', reference: args[2] ?? '' });
      console.log(ok ? 'Crédit ajouté' : 'Ce paiement a déjà été crédité');
      break;
    }
    case 'formule':
      await billing.setPlan(await idOf(args[0]), args[1]);
      console.log('Formule mise à jour');
      break;
    case 'solde':
      console.log(usd(await billing.balance(await idOf(args[0]))));
      break;
    case 'rapport':
      console.table(await billing.usageReport(args[0] ? await idOf(args[0]) : null));
      break;
    default:
      console.log('Commandes : compte, jeton, crediter, formule, solde, rapport');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await billing.close();
}
