// Copyright 2026 Kisaes LLC
// SPDX-License-Identifier: MIT
import {
  changePasswordRequestSchema,
  loginRequestSchema,
  logoutRequestSchema,
  magicLinkConsumeRequestSchema,
  magicLinkRequestSchema,
  passwordResetRequestSchema,
  refreshRequestSchema,
  setPasswordAfterMagicLinkRequestSchema,
} from '@vibept/shared';
import { Router } from 'express';
import { recordAuthEvent } from '../../services/auth-events.js';
import {
  buildAuthUser,
  changePassword,
  loginWithPassword,
  setPasswordAfterMagicLink,
} from '../../services/auth.js';
import {
  consumeMagicLink,
  getMagicLinkOptions,
  requestMagicLink,
  requestPasswordReset,
} from '../../services/magic-links.js';
import {
  issueAccessToken,
  revokeAllForUser,
  revokeRefreshToken,
  rotateRefreshToken,
} from '../../services/tokens.js';
import { assertSignInAllowed } from '../../services/employee-login.js';
import { findUserById, healEmployeeLinksForUser } from '../../services/users.js';
import { endSsoSession } from '../../services/vibe-auth/engine.js';
import {
  assertLinkSignInAllowed,
  assertLocalLoginAllowed,
  noteLocalLogin,
} from '../../services/vibe-auth/policy.js';
import { NotFound } from '../errors.js';
import { originForRequest } from '../outbound-origin.js';
import { requireAuth } from '../middleware/auth.js';
import { authRateLimiter } from '../middleware/rate-limit.js';

export const authRouter: Router = Router();

authRouter.post('/login', authRateLimiter, async (req, res, next) => {
  try {
    const body = loginRequestSchema.parse(req.body);
    const ctx = { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null };
    // Single sign-on policy: under oidc_only a firm user may not use a
    // password (break-glass excepted); client-company users always may.
    // Checked once the password verified, so a refusal reveals nothing to
    // someone who does not already hold the credential.
    const session = await loginWithPassword(body, ctx, { authorize: assertLocalLoginAllowed });
    await noteLocalLogin(session.user, ctx.ip);
    res.json({ data: session });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/refresh', authRateLimiter, async (req, res, next) => {
  try {
    const body = refreshRequestSchema.parse(req.body);
    const ctx = { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null };
    const rotated = await rotateRefreshToken(body.refreshToken, ctx);

    const user = await findUserById(rotated.userId);
    if (!user) throw NotFound('User no longer exists');
    try {
      await assertSignInAllowed(user);
    } catch (err) {
      // Every company switched this person's sign-in off: end the session.
      await revokeAllForUser(user.id);
      throw err;
    }

    // Self-heal link between this user and any employees rows with a
    // matching email but no user_id. Same helper as /auth/login and
    // /auth/magic/consume — runs BEFORE buildAuthUser so the
    // refreshed memberships payload reflects a newly-linked row on
    // this very refresh. A client that logged in before the link was
    // established no longer needs an explicit sign-out → sign-in to
    // pick up the fix; the next 15-minute refresh tick heals them.
    await healEmployeeLinksForUser(user.id, user.email);

    // A single sign-on session stays recognisably one across rotation:
    // sign-out needs the `sid` to find the identity behind it.
    const access = issueAccessToken(
      { id: user.id, email: user.email, roleGlobal: user.role_global },
      rotated.ssoSid ? { authMethod: 'sso', sid: rotated.ssoSid } : {},
    );

    await recordAuthEvent({
      eventType: 'refresh',
      userId: user.id,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });

    res.json({
      data: {
        accessToken: access.token,
        accessTokenExpiresAt: access.expiresAt.toISOString(),
        refreshToken: rotated.token,
        user: await buildAuthUser(user),
      },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', authRateLimiter, requireAuth, async (req, res, next) => {
  try {
    const body = logoutRequestSchema.parse(req.body ?? {});
    if (body.refreshToken) {
      await revokeRefreshToken(body.refreshToken);
    } else if (req.user) {
      await revokeAllForUser(req.user.id);
    }
    // A single sign-on session is ended server-side too: its identity row,
    // its refresh chain and — through the revocation list — this very
    // access token, which would otherwise keep working until it expires.
    if (req.user?.sid) await endSsoSession(req.user.sid);

    await recordAuthEvent({
      eventType: 'logout',
      userId: req.user?.id ?? null,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });

    res.json({ data: { ok: true } });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Magic link (passwordless) login
// ---------------------------------------------------------------------------

/** Public. LoginPage reads this before rendering so it can show/hide
 *  the email + SMS buttons based on what the appliance has configured. */
authRouter.get('/magic/options', async (_req, res, next) => {
  try {
    const data = await getMagicLinkOptions();
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

/** Request a magic link. Rate-limited (both here at the HTTP layer and
 *  again per-identifier inside the service). Always 204 on the happy
 *  path — we never reveal whether the identifier matched.
 *
 *  Origin precedence lives in `originForRequest`: PUBLIC_URL when the
 *  operator set one, else the client-supplied origin if it's on the
 *  ALLOWED_ORIGIN allowlist, else the request's own host. */
authRouter.post('/magic/request', authRateLimiter, async (req, res, next) => {
  try {
    const body = magicLinkRequestSchema.parse(req.body);
    // The single sign-on policy runs inside: under oidc_only no link goes
    // to a firm user, and the answer is the same 204 either way.
    await requestMagicLink({
      identifier: body.identifier,
      channel: body.channel,
      origin: originForRequest(req, body.origin),
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** "I forgot my password." Identical contract to /magic/request —
 *  always 204, never confirms the identifier exists, shares the same
 *  3-per-hour-per-identifier budget. Separate endpoint so the
 *  auth_events trail distinguishes a sign-in attempt from a credential
 *  change, which is what a security reviewer reads the log for.
 *
 *  The link lands on /auth/reset, which consumes the token for a
 *  magic-link-tagged session and then requires a new password before
 *  letting the user into the app. */
authRouter.post('/password-reset/request', authRateLimiter, async (req, res, next) => {
  try {
    const body = passwordResetRequestSchema.parse(req.body);
    // Single sign-on policy applied inside, silently (see /magic/request).
    await requestPasswordReset({
      identifier: body.identifier,
      channel: body.channel,
      origin: originForRequest(req, body.origin),
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

/** Consume a token. Called by the /auth/magic frontend page with the
 *  ?token=... it pulled out of the URL. Returns the standard
 *  AuthResponse — same shape as /auth/login — so the frontend can
 *  store the session through the existing authStore. */
authRouter.post('/magic/consume', authRateLimiter, async (req, res, next) => {
  try {
    const body = magicLinkConsumeRequestSchema.parse(req.body);
    // The policy refuses a firm user's link under oidc_only BEFORE it is
    // consumed, so a link issued ahead of the switch is not burned.
    const session = await consumeMagicLink({
      token: body.token,
      authorize: (userId, link) => assertLinkSignInAllowed(userId, { companyId: link.companyId }),
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    await noteLocalLogin(session.user, req.ip ?? null);
    res.json({ data: session });
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) return next(NotFound('No user in context'));
    const user = await findUserById(req.user.id);
    if (!user) return next(NotFound('User not found'));
    res.json({ data: await buildAuthUser(user) });
  } catch (err) {
    next(err);
  }
});

// Change password for the signed-in user. Rate-limited like the rest
// of the /auth/* endpoints so a compromised access token can't brute
// the current password by spamming this endpoint.
authRouter.post('/change-password', authRateLimiter, requireAuth, async (req, res, next) => {
  try {
    if (!req.user) return next(NotFound('No user in context'));
    const body = changePasswordRequestSchema.parse(req.body);
    await changePassword(
      req.user.id,
      body.currentPassword,
      body.newPassword,
      { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null },
      body.refreshToken,
    );
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Set a new password without requiring the current one. Only allowed
// when the calling session was minted via magic-link — the magic-link
// was the ownership proof within the last 15 minutes. A password-only
// session that tried this would be trivially takeover-able by anyone
// with a stolen access token.
authRouter.post('/set-password', authRateLimiter, requireAuth, async (req, res, next) => {
  try {
    if (!req.user) return next(NotFound('No user in context'));
    if (req.user.authMethod !== 'magic_link') {
      return next(
        new (await import('../errors.js')).HttpError(
          403,
          'wrong_auth_method',
          'Set-password without current-password requires a magic-link session. Sign out and click "Email me a login link" instead.',
        ),
      );
    }
    const body = setPasswordAfterMagicLinkRequestSchema.parse(req.body);
    await setPasswordAfterMagicLink(
      req.user.id,
      body.newPassword,
      { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null },
      body.refreshToken,
    );
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
