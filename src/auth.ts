import { readFile } from 'node:fs/promises';
import { createRemoteJWKSet, errors, importSPKI, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { RequestHandler, Request } from 'express';
import type { Config } from './config.js';
import type { Principal } from './contracts.js';
import { AppError } from './errors.js';

export type VerifyToken = (token: unknown) => Promise<Principal>;
export async function createTokenVerifier(config: Config): Promise<VerifyToken> {
  const key: CryptoKey | JWTVerifyGetKey = config.AUTH_JWKS_URL
    ? createRemoteJWKSet(new URL(config.AUTH_JWKS_URL), { timeoutDuration: 5000 })
    : await importSPKI(await readFile(config.AUTH_PUBLIC_KEY_PATH!, 'utf8'), 'RS256');
  return async token => {
    if (typeof token !== 'string' || token.length === 0 || token.length > 16384) {
      throw new AppError(401, 'TOKEN_INVALID', 'An access token is required');
    }
    try {
      const options = {
        issuer: config.AUTH_ISSUER, audience: config.AUTH_AUDIENCE,
        algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iss', 'aud'], clockTolerance: 0,
      };
      const { payload } = typeof key === 'function'
        ? await jwtVerify(token, key, options)
        : await jwtVerify(token, key, options);
      if (!payload.sub || payload.sub.length > 128 || !Number.isSafeInteger(payload.exp)) {
        throw new Error('Invalid subject/expiry');
      }
      const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(Boolean) : [];
      return {
        userId: payload.sub, expiresAt: payload.exp!, scopes: new Set(scopes),
        admin: Array.isArray(payload.roles) && payload.roles.includes('notification_admin'),
      };
    } catch (error) {
      throw new AppError(401, error instanceof errors.JWTExpired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID',
        error instanceof errors.JWTExpired ? 'Access token expired' : 'Access token could not be verified');
    }
  };
}

declare global { namespace Express { interface Request { principal?: Principal } } }
export function authenticate(verify: VerifyToken): RequestHandler {
  return async (req, _res, next) => {
    try {
      const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
      req.principal = await verify(match?.[1]);
      next();
    } catch (error) { next(error); }
  };
}
export function principal(req: Request): Principal { return req.principal!; }
export function requireScope(actor: Principal, scope: string): void {
  if (!actor.admin && !actor.scopes.has(scope)) throw new AppError(403, 'FORBIDDEN', `Required permission: ${scope}`);
}
export function requireOwner(actor: Principal, ownerId: string): void {
  if (!actor.admin && actor.userId !== ownerId) throw new AppError(403, 'FORBIDDEN', 'Only the owner or an administrator can perform this action');
}
export function isActive(actor: Principal): boolean { return actor.expiresAt * 1000 > Date.now(); }
