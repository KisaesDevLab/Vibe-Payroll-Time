// Copyright 2026 Kisaes LLC
// SPDX-License-Identifier: MIT
import crypto from 'node:crypto';
import {
  createPgStores,
  createVibeAuth,
  sendHttpResponse,
  toHttpRequest,
  type HttpResponse,
  type SessionAdapter,
  type SessionIdentity,
  type VibeAuth,
  type VibeUser,
} from '@kisaesdevlab/vibe-auth';
import { BREAKGLASS_EMAIL } from '@vibept/shared';
import type { Request, RequestHandler, Response } from 'express';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { parseAllowedOriginEntries } from '../../config/public-url.js';
import { db } from '../../db/knex.js';
import { recordAuthEvent } from '../auth-events.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import {
  issueAccessToken,
  issueRefreshToken,
  verifyAccessToken,
  type AccessTokenClaims,
} from '../tokens.js';
import { healEmployeeLinksForUser, markLoginSuccess, type UserRow } from '../users.js';
import {
  VIBE_PT_ADMIN_ROLE,
  VIBE_PT_ROLE_MAP,
  VIBE_PT_ROLES,
  createVibeUsers,
  ssoRequestContext,
  vibeAuditSink,
} from './users.js';
import { assertSignInAllowed } from '../employee-login.js';

/**
 * Vibe Auth (single sign-on) — the product side of the contract.
 *
 * The package (@kisaesdevlab/vibe-auth) owns the OIDC flow, the Settings →
 * Authentication API and the break-glass rules. This module supplies:
 *
 *   - A SessionAdapter for a stateless-JWT product. There is no cookie
 *     session to create: an SSO login mints the same access + refresh pair
 *     POST /auth/login does (the access token additionally carries a `sid`
 *     claim) and hands both to the SPA on the FRAGMENT of the post-login
 *     redirect — `/firm#sso_token=…&sso_refresh=…`. The browser never sends
 *     a fragment back, but the redirect's Location header carries it, so the
 *     request log scrubs Location (and URL) queries and fragments
 *     (config/logger.ts). The identity behind the session (issuer, subject,
 *     IdP session id, ID token) is parked in auth_sessions_oidc so logout
 *     and back-channel logout can find it.
 *   - Identity / settings / revocation stores on the package tables, the
 *     client secret wrapped with the appliance's AES-GCM key
 *     (services/crypto.ts), audit events into auth_events.
 *
 * Firm users only (./realm.ts). A client company's admins, supervisors and
 * employees are refused here and sign in locally in every mode. The kiosk
 * realm (device token + PIN/badge) lives under /api/v1/kiosk/* and this
 * engine only ever claims /auth/*, so kiosk pairing and punches are
 * untouched in every mode.
 *
 * Paths. Every deployment strips the SPA prefix before the API sees a
 * request, so the engine routes on `/auth/*` with an empty basePath. The
 * browser-facing prefix (`/time` on the appliance) comes from the public
 * URL and is applied to the paths the engine hands the BROWSER.
 *
 * Only the engine's own paths may be routed to this tier — the SPA owns
 * `/auth/magic` and `/auth/reset`. See docs/sso.md § Routing.
 */

const AUTH_PREFIX = '/auth';

/** The SPA's firm staff sign-in route (frontend LoginPage `FIRM_LOGIN_PATH`). */
export const FIRM_LOGIN_PATH = '/firm';
/** The SPA's ordinary sign-in route, for everyone else. */
const LOGIN_PATH = '/login';

/**
 * The settings page opens the test-connection popup by plain navigation,
 * so no bearer header travels with it. POST /auth/settings/test (which the
 * page calls first, WITH the bearer) answers with this short-lived cookie
 * scoped to the OIDC paths; the session lookup accepts it for that one
 * navigation only.
 */
const SSO_ADMIN_COOKIE = 'vibept_sso_admin';
const SSO_ADMIN_COOKIE_TTL_SEC = 10 * 60;

function bearerFrom(req: Request): string | null {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice('Bearer '.length).trim() : null;
}

function cookieFrom(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function isTestStartNavigation(req: Request): boolean {
  return req.method === 'GET' && req.path === `${AUTH_PREFIX}/oidc/start` && req.query.test === '1';
}

/**
 * The product session a request carries: its bearer, or — on the two
 * navigations of the Test-connection popup only — the admin cookie (the
 * start, and the callback where the package may rebind the session; see
 * `rebindIdentity`).
 */
async function sessionFor(
  req: Request,
  opts: { adminCookie?: boolean } = {},
): Promise<AccessTokenClaims | null> {
  const token =
    bearerFrom(req) ??
    (opts.adminCookie || isTestStartNavigation(req) ? cookieFrom(req, SSO_ADMIN_COOKIE) : null);
  if (!token) return null;
  try {
    const claims = verifyAccessToken(token);
    const revoked = await getVibeAuth().isRevoked(
      { userId: claims.sub, ...(claims.sid ? { sid: claims.sid } : {}) },
      (claims.iat ?? 0) * 1000,
    );
    return revoked ? null : claims;
  } catch {
    return null;
  }
}

/**
 * Revocation records for one session outlive the longest access token
 * (ACCESS_TOKEN_TTL_SECONDS) comfortably; the package's own back-channel
 * records use the same 24 hours.
 */
const SID_REVOKE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Ends one single sign-on session everywhere it lives: the identity row,
 * the refresh chain born from it, and — through the revocation list
 * (D16), keyed by this product's own `sid` — the access token still in
 * flight, which requireAuth then rejects on its next use instead of
 * honouring it until it expires. Other sessions of the same person (other
 * devices, a fresh sign-in) carry a different `sid` and live on.
 */
export async function endSsoSession(sid: string): Promise<void> {
  await db('auth_sessions_oidc').where({ sid }).delete();
  await db('refresh_tokens')
    .where({ sso_sid: sid })
    .whereNull('revoked_at')
    .update({ revoked_at: db.fn.now() });
  const now = new Date();
  await pgStores.revocations.revoke({ sid }, now, new Date(now.getTime() + SID_REVOKE_TTL_MS));
}

export interface SsoTokens {
  accessToken: string;
  refreshToken: string;
}

/** Mint the session an SSO login lands with — the same shape every other
 *  login mints, plus the `sid` that ties it to its identity row. */
async function mintSsoSession(
  user: VibeUser,
  identity: SessionIdentity,
  ctx: { ip: string | null; userAgent: string | null },
): Promise<SsoTokens> {
  const id = Number(user.id);
  // Re-read rather than trust `user.role`: role sync ran a moment ago, and
  // it may have been refused (last super_admin).
  const row = await db<UserRow>('users').where({ id }).whereNull('disabled_at').first();
  if (!row) throw new Error(`vibe-auth: user ${user.id} vanished during sign-in`);
  await assertSignInAllowed(row);

  await healEmployeeLinksForUser(row.id, row.email);

  const sid = crypto.randomBytes(16).toString('hex');
  await db('auth_sessions_oidc').insert({
    sid,
    user_id: row.id,
    issuer: identity.issuer,
    subject: identity.subject,
    oidc_sid: identity.sid ?? null,
    id_token: identity.idToken ?? null,
  });

  const access = issueAccessToken(
    { id: row.id, email: row.email, roleGlobal: row.role_global },
    { authMethod: 'sso', sid },
  );
  const refresh = await issueRefreshToken({
    userId: row.id,
    ip: ctx.ip,
    userAgent: ctx.userAgent,
    ssoSid: sid,
  });
  await markLoginSuccess(row.id);

  // Identity rows are otherwise deleted only by logout or back-channel
  // logout, so a session that simply expired would leave its row behind
  // for ever. Each SSO login sweeps the rows no live refresh token points
  // at (the table is small; no scheduler needed). The hour of grace keeps
  // a concurrent sign-in's just-inserted row out of the sweep.
  await db('auth_sessions_oidc')
    .where('created_at', '<', new Date(Date.now() - 60 * 60 * 1000))
    .whereNotExists(
      db('refresh_tokens')
        .whereRaw('refresh_tokens.sso_sid = auth_sessions_oidc.sid')
        .whereNull('revoked_at')
        .where('expires_at', '>', db.fn.now())
        .select(db.raw('1')),
    )
    .delete();

  return { accessToken: access.token, refreshToken: refresh.token };
}

const sessions: SessionAdapter<Request, Response> = {
  async create(req: Request, res: Response, user: VibeUser, identity: SessionIdentity) {
    // vibeAuthMiddleware() appends the pair to the engine's post-login redirect.
    res.locals.vibeAuthTokens = await mintSsoSession(user, identity, {
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
  },

  /** The client discards its tokens; server-side we end the session: the
   *  identity row, its refresh chain and the access token itself. */
  async destroy(req: Request) {
    const s = await sessionFor(req);
    if (s?.sid) await endSsoSession(s.sid);
  },

  async currentUserId(req: Request) {
    return (await sessionFor(req))?.sub ?? null;
  },

  async currentIdentity(req: Request) {
    const s = await sessionFor(req);
    if (!s?.sid) return null;
    const row = await db('auth_sessions_oidc').where({ sid: s.sid }).first<{
      issuer: string;
      subject: string;
      oidc_sid: string | null;
      id_token: string | null;
    }>();
    if (!row) return null;
    return {
      issuer: row.issuer,
      subject: row.subject,
      ...(row.oidc_sid ? { sid: row.oidc_sid } : {}),
      ...(row.id_token ? { idToken: row.id_token } : {}),
    };
  },

  /**
   * Keep the admin's session across Settings → Test connection (package
   * 1.0.21). The test signs in again with `prompt=login`; authentik answers
   * by replacing its own session and posting back-channel logout for the
   * old `sid`, which used to end the admin's product session. The package
   * now holds that logout while the test runs and, when the test signed in
   * as the same IdP account, calls this on the CALLBACK — a plain
   * navigation with no bearer, so the session comes from the admin cookie
   * (its Path covers `/auth/oidc/*`). The identity row moves to the new
   * OP session; a later logout for the old `sid` then ends nothing here.
   * Throwing (no session, or a row that is not this identity's) makes the
   * package carry the held logout out, as before 1.0.21.
   *
   * No `markStepUp`: this product has no step-up gates, so
   * `/auth/oidc/start?reauth=1` answers 409 `reauth_unsupported`.
   */
  async rebindIdentity(req: Request, _res: Response, identity: SessionIdentity) {
    const s = await sessionFor(req, { adminCookie: true });
    if (!s?.sid) throw new Error('no SSO session to rebind');
    const moved = await db('auth_sessions_oidc')
      .where({
        sid: s.sid,
        user_id: Number(s.sub),
        issuer: identity.issuer,
        subject: identity.subject,
      })
      .update({ oidc_sid: identity.sid ?? null, id_token: identity.idToken ?? null });
    if (moved === 0) throw new Error('the session is not linked to this identity');
  },

  /**
   * Back-channel logout. The package puts the user on the revocation list
   * right after this, which kills every outstanding ACCESS token on its
   * next request; here we end what would mint new ones. All of the user's
   * refresh tokens go, not just the SSO-born ones: the IdP saying "this
   * person is signed out" has to mean it, and under oidc_only a surviving
   * password-era refresh chain would otherwise live on for 30 days.
   */
  async destroyByIdentity(i) {
    const userId = i.userId !== undefined ? Number(i.userId) : NaN;
    const rows = await db('auth_sessions_oidc')
      .where((b) => {
        let any = false;
        if (i.sid) {
          b.orWhere({ oidc_sid: i.sid });
          any = true;
        }
        if (i.subject) {
          b.orWhere({ issuer: i.issuer, subject: i.subject });
          any = true;
        }
        if (Number.isInteger(userId)) {
          b.orWhere({ user_id: userId });
          any = true;
        }
        if (!any) b.whereRaw('false');
      })
      .delete()
      .returning<Array<{ sid: string; user_id: number }>>(['sid', 'user_id']);

    // The package revokes the user and the IdP's `sid`, which never matches
    // a token here (their `sid` is this product's own). Revoke each ended
    // row's own `sid` too, so a sid-only logout kills its access tokens.
    const now = new Date();
    for (const r of rows) {
      await pgStores.revocations.revoke(
        { sid: r.sid },
        now,
        new Date(now.getTime() + SID_REVOKE_TTL_MS),
      );
    }

    // An OP session id alone (no subject, no user) is the package ending
    // what is still on an OP session the person has since left — after a
    // Test connection moved their session on (rebindIdentity). End only
    // the refresh chains of the rows that were on it, not the person's.
    if (!i.subject && !Number.isInteger(userId)) {
      if (rows.length > 0) {
        await db('refresh_tokens')
          .whereIn(
            'sso_sid',
            rows.map((r) => r.sid),
          )
          .whereNull('revoked_at')
          .update({ revoked_at: db.fn.now() });
      }
      return rows.length;
    }

    const userIds = new Set(rows.map((r) => r.user_id));
    if (Number.isInteger(userId)) userIds.add(userId);
    if (userIds.size > 0) {
      await db('refresh_tokens')
        .whereIn('user_id', [...userIds])
        .whereNull('revoked_at')
        .update({ revoked_at: db.fn.now() });
    }
    return rows.length;
  },
};

/**
 * The package's stores speak parameterised SQL with $1..$n placeholders.
 * knex.raw() insists on counting `?` bindings, so run them on a pooled pg
 * connection borrowed from knex instead.
 */
interface RawPgConnection {
  query(sql: string, params: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}
async function pgQuery(
  sql: string,
  params: unknown[] = [],
): Promise<Array<Record<string, unknown>>> {
  const client = db.client as {
    acquireConnection(): Promise<RawPgConnection>;
    releaseConnection(c: RawPgConnection): Promise<void>;
  };
  const conn = await client.acquireConnection();
  try {
    return (await conn.query(sql, params)).rows;
  } finally {
    await client.releaseConnection(conn);
  }
}

/**
 * This product's public URL INCLUDING its path prefix. The console's
 * VIBE_OIDC_PUBLIC_URL wins when set (it is what the broker registered the
 * redirect URI from); otherwise PUBLIC_URL, otherwise the first literal
 * ALLOWED_ORIGIN — the same precedence outbound links already use. The
 * scheme is whatever those carry: a LAN appliance is plain http, and
 * nothing here may assume https.
 */
function resolvePublicUrl(): string | undefined {
  const fromConsole = process.env.VIBE_OIDC_PUBLIC_URL?.trim();
  const firstAllowed = parseAllowedOriginEntries(env.ALLOWED_ORIGIN).find(
    (e) => e.kind === 'literal',
  );
  const url = fromConsole || env.PUBLIC_URL || (firstAllowed?.value as string | undefined);
  return url?.replace(/\/+$/, '');
}

/** The package's stores on this product's tables. Module-level so
 *  endSsoSession can reach the revocation list without the engine. */
const pgStores = createPgStores({ query: pgQuery });

let instance: VibeAuth | null = null;
let spaPrefix = '';

/** Built on first use. Changing a URL-derived env value needs a restart. */
export function getVibeAuth(): VibeAuth {
  if (instance) return instance;

  const publicUrl = resolvePublicUrl();
  try {
    spaPrefix = publicUrl ? new URL(publicUrl).pathname.replace(/\/+$/, '') : '';
  } catch {
    spaPrefix = '';
  }

  instance = createVibeAuth({
    product: {
      slug: 'vibe-payroll',
      name: 'Vibe Payroll & Time',
      roles: {
        roles: VIBE_PT_ROLES,
        adminRole: VIBE_PT_ADMIN_ROLE,
        defaultRoleMap: VIBE_PT_ROLE_MAP,
      },
    },
    users: createVibeUsers(),
    // Not the package default (vibe-breakglass@vibe-auth.local): the CLI
    // adapter creates the account under this address, and the policy hooks
    // must recognise it by email as well as by the bare username.
    breakglassEmail: BREAKGLASS_EMAIL,
    session: sessions,
    identities: pgStores.identities,
    settings: pgStores.settings,
    revocations: pgStores.revocations,
    secretWrap: {
      wrap: async (plaintext) => encryptSecret(plaintext),
      unwrap: async (wrapped) => decryptSecret(wrapped),
    },
    audit: vibeAuditSink,
    basePath: '',
    // SSO lives on the firm's own sign-in page, /firm — never on /login,
    // which is what client-company users see (docs/sso.md § Scope).
    loginPath: `${spaPrefix}${FIRM_LOGIN_PATH}`,
    breakglassLoginPath: `${spaPrefix}/login/local`,
    // The SPA reads the tokens off the fragment wherever it lands; /firm
    // renders without a session and is where the person started.
    defaultReturnTo: `${spaPrefix}${FIRM_LOGIN_PATH}`,
    ...(publicUrl ? { publicUrl } : {}),
    trustProxy: true,
    // The per-sign-in cookie (login CSRF binding, 1.0.28) follows the same
    // COOKIE_SECURE switch as this product's own cookies: a LAN appliance
    // is plain http and a Secure cookie would never come back.
    loginCookieSecure: (req) => {
      const raw = req.raw?.req as Request | undefined;
      return raw ? cookieIsSecure(raw) : env.COOKIE_SECURE === true;
    },
    syncRoles: true,
    logger: {
      info: (msg, meta) => logger.info(meta ?? {}, msg),
      warn: (msg, meta) => logger.warn(meta ?? {}, msg),
      error: (msg, meta) => logger.error(meta ?? {}, msg),
    },
  });
  return instance;
}

/**
 * Boot: resolve config and begin IdP discovery. Throws only for the one
 * refusal the package makes at startup — oidc_only with no active
 * break-glass user — which server.ts lets abort the boot with the
 * package's own message. An unreachable IdP never throws.
 */
export async function startVibeAuth(): Promise<void> {
  const auth = getVibeAuth();
  await auth.start();
  const s = auth.status();
  logger.info(
    { mode: s.mode, sso: s.oidc.enabled ? s.oidc.issuer : 'off', prefix: spaPrefix || '/' },
    'vibe-auth started',
  );
  // First IdP discovery, logged when it settles. Never awaited: an
  // unreachable IdP must not hold up the boot.
  if (s.oidc.enabled) {
    void auth.ready().then(
      (ok) =>
        ok
          ? logger.info({ issuer: s.oidc.issuer }, 'vibe-auth: identity provider reachable')
          : logger.warn({ issuer: s.oidc.issuer }, 'vibe-auth: identity provider unreachable'),
      () => undefined,
    );
  }
}

export function stopVibeAuth(): void {
  instance?.stop();
}

/** For tests: drop the singleton so the next getVibeAuth() re-reads env. */
export function _resetVibeAuth(): void {
  instance?.stop();
  instance = null;
  spaPrefix = '';
}

/** The post-login hand-off: both tokens ride the redirect's fragment,
 *  replacing any fragment already there. Never a query string. */
export function withSsoTokens(location: string, tokens: SsoTokens): string {
  const fragment = new URLSearchParams({
    sso_token: tokens.accessToken,
    sso_refresh: tokens.refreshToken,
  });
  return `${location.split('#')[0]}#${fragment.toString()}`;
}

/**
 * Which /auth/* paths the auth rate limiter covers (app.ts): the
 * browser-driven OIDC steps and the admin test-connection popup. NOT the
 * back-channel logout — the identity provider posts those from ONE address
 * for every user — and not the status / me / settings reads.
 */
const RATE_LIMITED_AUTH_PATHS = new Set([
  `${AUTH_PREFIX}/oidc/start`,
  `${AUTH_PREFIX}/oidc/callback`,
  `${AUTH_PREFIX}/oidc/exchange`,
  `${AUTH_PREFIX}/settings/test`,
]);
export function isRateLimitedAuthPath(path: string): boolean {
  return RATE_LIMITED_AUTH_PATHS.has(path.replace(/\/+$/, ''));
}

function isJsonObject(body: unknown): body is Record<string, unknown> {
  return !!body && typeof body === 'object' && !Buffer.isBuffer(body) && !Array.isArray(body);
}

/** Prefix a path the engine built for the browser with the SPA prefix. */
function withPrefix(v: string): string {
  return v.startsWith(AUTH_PREFIX) ? spaPrefix + v : v;
}

function cookieIsSecure(req: Request): boolean {
  return env.COOKIE_SECURE === 'auto' ? req.secure : env.COOKIE_SECURE;
}

/** What a client-company user sees instead of the package's "Your account
 *  is disabled": they are not disabled, they are at the wrong door. */
export const CLIENT_USER_SSO_MESSAGE =
  'Single sign-on is for firm staff. Your company account signs in on the regular sign-in page with your email and password, or an emailed sign-in link.';
const DISABLED_MESSAGE = 'Your account is disabled.';

async function handleAuthRequest(req: Request, res: Response): Promise<boolean> {
  const auth = getVibeAuth();
  const ctx = { refusedClientUserId: null as number | null };
  const r: HttpResponse | null = await ssoRequestContext.run(ctx, () =>
    auth.handle(toHttpRequest(req, res)),
  );
  if (!r) return false;

  // A client-company user reached the IdP's sign-in. The engine refused
  // them as inactive (./users.ts); say why, and record it as ours.
  if (
    ctx.refusedClientUserId !== null &&
    req.path === `${AUTH_PREFIX}/oidc/callback` &&
    typeof r.body === 'string'
  ) {
    // …and send their "Back to sign-in" to /login, not the firm's page.
    r.body = r.body
      .split(DISABLED_MESSAGE)
      .join(CLIENT_USER_SSO_MESSAGE)
      .split(`href="${spaPrefix}${FIRM_LOGIN_PATH}"`)
      .join(`href="${spaPrefix}${LOGIN_PATH}"`);
    await recordAuthEvent({
      eventType: 'login_failure',
      userId: ctx.refusedClientUserId,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
      metadata: { reason: 'sso_client_company_user' },
    });
  }

  // Post-login hand-off: the session adapter minted the pair.
  const tokens = res.locals.vibeAuthTokens as SsoTokens | undefined;
  if (tokens && r.status >= 300 && r.status < 400 && r.headers.location) {
    r.headers.location = withSsoTokens(r.headers.location, tokens);
  }

  // Test-connection popup: hand the admin's bearer to the OIDC start path
  // as a cookie, since the popup is a plain navigation (SSO_ADMIN_COOKIE).
  if (req.method === 'POST' && req.path === `${AUTH_PREFIX}/settings/test` && r.status === 200) {
    const bearer = bearerFrom(req);
    if (bearer) {
      res.cookie(SSO_ADMIN_COOKIE, bearer, {
        maxAge: SSO_ADMIN_COOKIE_TTL_SEC * 1000,
        httpOnly: true,
        secure: cookieIsSecure(req),
        sameSite: 'lax',
        path: `${spaPrefix}${AUTH_PREFIX}/oidc`,
      });
    }
  }

  // Browser-facing paths in JSON answers get the SPA prefix.
  if (spaPrefix && isJsonObject(r.body)) {
    if (typeof r.body.url === 'string') r.body.url = withPrefix(r.body.url);
    const oidc = r.body.oidc;
    if (isJsonObject(oidc) && typeof oidc.startPath === 'string') {
      oidc.startPath = withPrefix(oidc.startPath);
    }
  }

  // The engine's own pages (signed out, sign-in error, test result) carry
  // an inline style and, for the popup, an inline postMessage script. Give
  // them a CSP that permits exactly that, and let the popup keep
  // window.opener (helmet's COOP default would sever it).
  if ((r.headers['content-type'] ?? '').startsWith('text/html')) {
    r.headers['content-security-policy'] =
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
    res.removeHeader('Cross-Origin-Opener-Policy');
  }

  sendHttpResponse(res, r);
  return true;
}

/**
 * Express middleware for the engine's routes. Mount at app level after the
 * body parsers (the back-channel logout posts a form; app.ts already
 * parses urlencoded bodies globally); it passes every path outside /auth/*
 * straight through.
 */
export function vibeAuthMiddleware(): RequestHandler {
  return (req, res, next) => {
    if (req.path !== AUTH_PREFIX && !req.path.startsWith(`${AUTH_PREFIX}/`)) return next();
    handleAuthRequest(req, res)
      .then((handled) => {
        if (!handled) next();
      })
      .catch(next);
  };
}
