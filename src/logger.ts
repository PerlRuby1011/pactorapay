import pino from 'pino';

/** Structured, redacted logs. Keys, signatures over secrets, raw reports and model reasoning are never logged. */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      '*.privateKey',
      '*.agentKey',
      '*.providerSignerKey',
      '*.attackerKey',
      'privateKey',
      'secrets',
      '*.secrets',
      'rawTx',
      '*.rawTx',
      'req.headers.cookie',
      'req.headers.authorization',
      '*.apiKey',
      '*.llmApiKey',
      'llmApiKey',
      '*.authorization',
      'headers.authorization',
    ],
    censor: '[redacted]',
  },
  base: { svc: process.env.PROOFPAY_SERVICE ?? 'proofpay' },
});
export type Logger = pino.Logger;
