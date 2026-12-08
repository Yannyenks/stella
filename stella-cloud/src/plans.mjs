// Formules STELLA et droits associés. Le serveur est la seule source de vérité des droits.

export const PLANS = {
  starter: {
    label: 'Starter',
    priceUsd: 10,
    includedCreditUsd: 10,
    models: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
    features: {
      terminal: false,
      desktopControl: false,
      browser: true,
      files: true,
      agentsMax: 1,
      automationsMax: 3,
      documentIndexMax: 1_000,
      video: false,
      design: false,
      devices: 1,
    },
  },
  business: {
    label: 'Business',
    priceUsd: 30,
    includedCreditUsd: 30,
    models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'],
    features: {
      terminal: true,
      desktopControl: true,
      browser: true,
      files: true,
      agentsMax: 4,
      automationsMax: 20,
      documentIndexMax: 20_000,
      video: true,
      design: true,
      devices: 1,
    },
  },
  premium: {
    label: 'Premium',
    priceUsd: 139,
    includedCreditUsd: 139,
    models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1'],
    features: {
      terminal: true,
      desktopControl: true,
      browser: true,
      files: true,
      agentsMax: null,
      automationsMax: null,
      documentIndexMax: null,
      video: true,
      design: true,
      devices: 1,
      priority: true,
    },
  },
  entreprise: {
    label: 'Entreprise',
    priceUsd: null,
    includedCreditUsd: 0,
    models: ['*'],
    features: {
      terminal: true,
      desktopControl: true,
      browser: true,
      files: true,
      agentsMax: null,
      automationsMax: null,
      documentIndexMax: null,
      video: true,
      design: true,
      devices: null,
      priority: true,
      onPremise: true,
      sso: true,
    },
  },
};

export function getPlan(code) {
  const plan = PLANS[code];
  if (!plan) throw new Error(`Formule inconnue : ${code}`);
  return plan;
}

/** Un modèle est autorisé si la formule le liste, ou liste « * » (Entreprise). */
export function planAllowsModel(code, model) {
  const { models } = getPlan(code);
  return models.includes('*') || models.includes(model);
}
