require('dotenv').config();
// STELLA : clés confiées par l'utilisateur (NVIDIA par domaine…), hors du dépôt ; .env garde la priorité.
require('dotenv').config({
  path: process.env.STELLA_KEYS_FILE || require('path').join(require('os').homedir(), '.stella', 'cles.env'),
  override: false,
  quiet: true,
});

function isTruthy(value) {
  return value?.trim().toLowerCase() === 'true';
}

function isTelemetryEnabled() {
  const signalEnabled =
    isTruthy(process.env.OTEL_TRACING_ENABLED) || isTruthy(process.env.OTEL_LOGS_ENABLED);
  return signalEnabled && !isTruthy(process.env.OTEL_SDK_DISABLED);
}

if (isTelemetryEnabled()) {
  const {
    initializeTelemetry,
    telemetryMiddleware,
    telemetryErrorMiddleware,
  } = require('@librechat/api/telemetry');
  const controller = initializeTelemetry();

  module.exports = {
    get enabled() {
      return controller.enabled;
    },
    get status() {
      return controller.status;
    },
    shutdown: controller.shutdown,
    telemetryMiddleware,
    telemetryErrorMiddleware,
  };
} else {
  module.exports = {
    enabled: false,
    get status() {
      return 'disabled';
    },
    shutdown: async () => {},
    telemetryMiddleware: (_req, _res, next) => next(),
    telemetryErrorMiddleware: (err, _req, _res, next) => next(err),
  };
}
