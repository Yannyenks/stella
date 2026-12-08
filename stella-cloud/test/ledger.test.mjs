import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { freshBilling } from './helpers.mjs';
import { providerCost, reservationFor, salePrice } from '../src/pricing.mjs';

let billing;
before(async () => {
  billing = await freshBilling();
});
after(async () => {
  await billing.close();
});

test('crédit, réservation et règlement au prix réel ×4', async () => {
  const id = await billing.createAccount({ email: 'a@exemple.com', plan: 'business' });
  await billing.credit(id, 5_000_000, { reference: 'paiement-1' });
  const usage = { input_tokens: 1000, output_tokens: 500 };
  const r = await billing.reserve(id, 'claude-sonnet-5-5', reservationFor('claude-sonnet-5-5', 3000, 1024));
  const cost = providerCost('claude-sonnet-5-5', usage);
  await billing.settle(r, { model: 'claude-sonnet-5-5', usage, costMicro: cost, priceMicro: salePrice(cost) });
  assert.equal(cost, 2000 + 5000);
  assert.equal(await billing.balance(id), 5_000_000 - 28_000);
});

test("un même paiement ne crédite qu'une fois", async () => {
  const id = await billing.createAccount({ email: 'b@exemple.com' });
  assert.equal(await billing.credit(id, 1_000_000, { kind: 'purchase', reference: 'cinetpay-42' }), true);
  assert.equal(await billing.credit(id, 1_000_000, { kind: 'purchase', reference: 'cinetpay-42' }), false);
  assert.equal(await billing.balance(id), 1_000_000);
});

test('les réservations concurrentes ne dépassent jamais le solde', async () => {
  const id = await billing.createAccount({ email: 'c@exemple.com' });
  await billing.credit(id, 1_000_000);
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () => billing.reserve(id, 'claude-haiku-5-5', 300_000)),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  assert.equal(await billing.balance(id), 100_000);
});

test('une réservation libérée rend tout le crédit, une seule fois', async () => {
  const id = await billing.createAccount({ email: 'd@exemple.com' });
  await billing.credit(id, 1_000_000);
  const r = await billing.reserve(id, 'claude-haiku-5-5', 400_000);
  await billing.release(r);
  await billing.release(r);
  assert.equal(await billing.balance(id), 1_000_000);
});

test('jeton révoqué refusé, compte suspendu refusé', async () => {
  const id = await billing.createAccount({ email: 'e@exemple.com' });
  const token = await billing.issueToken(id);
  assert.equal((await billing.authenticate(token)).id, id);
  await billing.setStatus(id, 'suspended');
  await assert.rejects(billing.authenticate(token), /suspendu/);
  await billing.setStatus(id, 'active');
  await billing.revokeToken(token);
  await assert.rejects(billing.authenticate(token), /révoqué/);
});
