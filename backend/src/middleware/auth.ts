import type { Request, RequestHandler } from 'express';
import { hasPermission, type Permission, type Role } from '@fixora/shared-types';
import { prisma } from '../config/prisma';
import { verifyAccessToken } from '../services/token.service';
import { AppError } from '../utils/AppError';

/**
 * Live account check behind every signed-in request: a blocked/suspended user, or staff whose role
 * was changed, lose access within seconds instead of keeping a 15-minute token. Cached briefly so
 * a screen's burst of requests costs one primary-key lookup.
 */
const ACCOUNT_CACHE_MS = 20_000;
const accounts = new Map<string, { role: Role; status: string; at: number }>();

/** Drop the cached account (role/status just changed). */
export function forgetAccount(userId: string) {
  accounts.delete(userId);
}

async function currentAccount(userId: string) {
  const hit = accounts.get(userId);
  if (hit && Date.now() - hit.at < ACCOUNT_CACHE_MS) return hit;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
  if (!u) {
    accounts.delete(userId);
    return null;
  }
  if (accounts.size > 20_000) accounts.clear();
  const row = { role: u.role as Role, status: u.status as string, at: Date.now() };
  accounts.set(userId, row);
  return row;
}

/** Requires a valid Bearer access token for an active account with that role; sets `req.auth`. */
export function authenticate(): RequestHandler {
  return async (req, _res, next) => {
    try {
      const header = req.headers.authorization;
      if (!header?.startsWith('Bearer ')) return next(AppError.unauthorized());
      const { sub, role } = verifyAccessToken(header.slice(7).trim());
      let account = await currentAccount(sub);
      // The cache may predate a just-made change (e.g. a customer who just became a partner): confirm fresh.
      if (account && (account.status !== 'ACTIVE' || account.role !== role)) {
        forgetAccount(sub);
        account = await currentAccount(sub);
      }
      if (!account || account.status !== 'ACTIVE') {
        return next(AppError.unauthorized('Your account is not active. Please contact RapidFix support.', 'ACCOUNT_INACTIVE'));
      }
      // Role changed since this token was issued: make the app refresh (the new token carries the new role).
      if (account.role !== role) return next(AppError.unauthorized('Your access has changed. Please continue.', 'TOKEN_EXPIRED'));
      req.auth = { userId: sub, role };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Attaches `req.auth` when a valid token is present; guests pass through untouched. */
export function optionalAuthenticate(): RequestHandler {
  return (req, _res, next) => {
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      try {
        const { sub, role } = verifyAccessToken(header.slice(7).trim());
        req.auth = { userId: sub, role };
      } catch {
        // An expired token on a public route is treated as a guest.
      }
    }
    next();
  };
}

/** Restricts a route to the given roles. Must run after `authenticate()`. */
export function authorize(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!roles.includes(req.auth.role)) return next(AppError.forbidden());
    next();
  };
}

/** Admin capability check (SUPER_ADMIN / ADMIN / OPERATIONS / SUPPORT / FINANCE matrix). */
export function requirePermission(permission: Permission): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!hasPermission(req.auth.role, permission)) return next(AppError.forbidden());
    next();
  };
}

/** Any one of several permissions (e.g. reading a booking from the payments or complaints module). */
export function requireAnyPermission(...permissions: Permission[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!permissions.some((p) => hasPermission(req.auth!.role, p))) return next(AppError.forbidden());
    next();
  };
}

/** For handlers behind `authenticate()` — narrows `req.auth` without non-null assertions. */
export function authOf(req: Request) {
  if (!req.auth) throw AppError.unauthorized();
  return req.auth;
}
