// Copyright 2026 Kisaes LLC
// SPDX-License-Identifier: MIT
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import express from 'express';
import { pino } from 'pino';
import { pinoHttp } from 'pino-http';
import { describe, expect, it } from 'vitest';
import { httpLoggerOptions, loggerOptions, scrubUrl } from '../logger.js';

const SECRETS = {
  cookie: 'cookie-secret-admin-access-token',
  setCookie: 'set-cookie-secret-admin-access-token',
  bearer: 'bearer-secret-access-token',
  kioskDevice: 'kiosk-device-secret-token',
  kioskSession: 'kiosk-employee-session-secret',
  ssoAccess: 'sso-access-secret.jwt.sig',
  ssoRefresh: 'sso-refresh-secret-30-days',
  code: 'oidc-authorization-code-secret',
  state: 'oidc-state-secret',
};

/** One request through an app wired with the API's real logger options
 *  (config/logger.ts), at `info` into memory. Returns the raw log output. */
async function logOneRequest(): Promise<string> {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  const log = pino({ ...loggerOptions, level: 'info' }, sink);

  const app = express();
  app.use(pinoHttp(httpLoggerOptions(log)));
  // The SSO callback's shape: sets the admin cookie, hands the token pair
  // to the SPA on the redirect's fragment (services/vibe-auth/engine.ts).
  app.get('/auth/oidc/callback', (_req, res) => {
    res.cookie('vibept_sso_admin', SECRETS.setCookie, { httpOnly: true });
    res.redirect(
      302,
      `/time/firm#sso_token=${SECRETS.ssoAccess}&sso_refresh=${SECRETS.ssoRefresh}`,
    );
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(
      `http://127.0.0.1:${port}/auth/oidc/callback?code=${SECRETS.code}&state=${SECRETS.state}`,
      {
        redirect: 'manual',
        headers: {
          cookie: `vibept_sso_admin=${SECRETS.cookie}`,
          authorization: `Bearer ${SECRETS.bearer}`,
          'x-kiosk-device-token': SECRETS.kioskDevice,
          'x-kiosk-employee-session': SECRETS.kioskSession,
        },
      },
    );
    expect(res.status).toBe(302);
    // The sanity of the test: the secrets really were on the wire.
    expect(res.headers.get('location')).toContain(SECRETS.ssoAccess);
    expect(res.headers.get('set-cookie')).toContain(SECRETS.setCookie);
    for (let i = 0; i < 50 && !lines.some((l) => l.includes('request completed')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return lines.join('');
}

describe('API request log', () => {
  it('keeps tokens, cookies and auth codes out of the log line', async () => {
    const out = await logOneRequest();

    // A line was written, and it still says what happened.
    expect(out).toContain('request completed');
    for (const [name, secret] of Object.entries(SECRETS)) {
      expect.soft(out, `${name} leaked into the log`).not.toContain(secret);
    }
    const entry = JSON.parse(out.trim().split('\n').pop()!);
    expect(entry.req.url).toBe('/auth/oidc/callback?[REDACTED]');
    expect(entry.req.query).toBeUndefined();
    expect(entry.req.headers.cookie).toBe('[REDACTED]');
    expect(entry.res.statusCode).toBe(302);
    expect(entry.res.headers.location).toBe('/time/firm#[REDACTED]');
    expect(entry.res.headers['set-cookie']).toBe('[REDACTED]');
  });
});

describe('scrubUrl', () => {
  it.each([
    ['/api/v1/health', '/api/v1/health'],
    ['/auth/magic?token=abc', '/auth/magic?[REDACTED]'],
    ['/firm#sso_token=a&sso_refresh=b', '/firm#[REDACTED]'],
    ['https://idp/end-session?id_token_hint=x#y', 'https://idp/end-session?[REDACTED]'],
  ])('%s → %s', (input, expected) => {
    expect(scrubUrl(input)).toBe(expected);
  });
});
