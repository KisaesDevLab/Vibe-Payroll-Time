// Copyright 2026 Kisaes LLC
// SPDX-License-Identifier: MIT
import { pino, type Logger as PinoLogger, type LoggerOptions } from 'pino';
import type { Options as HttpLoggerOptions } from 'pino-http';
import { env, isProd } from './env.js';

/**
 * Credentials that must never reach a log line. pino-http logs every
 * request's and response's headers, so the cookie and token headers are
 * censored here. Location and the request URL are scrubbed by the
 * serializers below instead, so the path stays readable.
 */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-kiosk-device-token"]',
  'req.headers["x-kiosk-employee-session"]',
  'res.headers["set-cookie"]',
  'password',
  'passwordHash',
  'pinHash',
];

export const LOG_CENSOR = '[REDACTED]';

export const loggerOptions: LoggerOptions = {
  level: env.LOG_LEVEL,
  base: { service: 'vibept-api', appliance_id: env.APPLIANCE_ID },
  redact: { paths: LOG_REDACT_PATHS, censor: LOG_CENSOR },
};

export const logger = pino({
  ...loggerOptions,
  transport: isProd
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:HH:MM:ss.l',
          ignore: 'pid,hostname',
        },
      },
});

export type Logger = typeof logger;

/**
 * Keep the path of a URL, censor its query string and fragment. Query
 * strings carry the OIDC callback's `code`/`state`; the post-login
 * redirect's fragment carries the SSO access + refresh tokens
 * (`#sso_token=…&sso_refresh=…`); a logout redirect's query carries
 * `id_token_hint`.
 */
export function scrubUrl(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : `${url.slice(0, cut)}${url[cut]}${LOG_CENSOR}`;
}

/** Request / response log serializers for pino-http. They receive the
 *  object pino's standard serializers already built. */
export const httpLogSerializers = {
  req(req: Record<string, unknown>): Record<string, unknown> {
    if (typeof req.url === 'string') req.url = scrubUrl(req.url);
    // The parsed query is the same secrets again.
    delete req.query;
    return req;
  },
  res(res: Record<string, unknown>): Record<string, unknown> {
    const headers = res.headers as Record<string, unknown> | undefined;
    if (headers && typeof headers === 'object') {
      const location = headers.location;
      if (location !== undefined) {
        res.headers = {
          ...headers,
          location: typeof location === 'string' ? scrubUrl(location) : LOG_CENSOR,
        };
      }
    }
    return res;
  },
};

/** pino-http options for the API (app.ts). */
export function httpLoggerOptions(log: PinoLogger): HttpLoggerOptions {
  return {
    logger: log,
    serializers: httpLogSerializers,
    customLogLevel: (_req, res, err) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
  };
}

const VALID_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);

/**
 * Change the running logger level without a restart. SuperAdmin-facing
 * settings call this after patching the DB so a `info` → `debug` swap
 * takes effect immediately for the next request.
 */
export function setLogLevel(level: string): void {
  if (!VALID_LEVELS.has(level)) {
    logger.warn({ level }, 'refusing to set invalid log level');
    return;
  }
  if (logger.level !== level) {
    logger.info({ from: logger.level, to: level }, 'log level changed at runtime');
    logger.level = level;
  }
}
