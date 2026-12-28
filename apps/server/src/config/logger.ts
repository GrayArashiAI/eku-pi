import pino, { type Logger } from 'pino';

export function createLogger(level = 'info'): Logger {
  return pino({
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        '*.apiKey',
        '*.secret',
        '*.appSecret',
        '*.sessdata',
        '*.token',
      ],
      censor: '[REDACTED]',
    },
  });
}
