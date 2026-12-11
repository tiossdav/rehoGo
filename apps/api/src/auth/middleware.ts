import type { Request, RequestHandler, Response } from 'express';
import { HttpError } from '../http.ts';
import type { Role, UserDoc } from '../schema.ts';
import { type AuthDeps, userForToken } from './service.ts';

export const bearer = (req: Request): string | null => /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')?.[1] ?? null;

/** Rejects anyone not signed in. With roles, also rejects users holding none of them. */
export function requireUser(deps: AuthDeps, ...roles: Role[]): RequestHandler {
  return async (req, res, next) => {
    const token = bearer(req);
    const user = token ? await userForToken(deps, token) : null;
    if (!user) throw new HttpError(401, 'sign_in_required');
    if (roles.length && !roles.some((r) => user.roles.includes(r))) throw new HttpError(403, 'not_allowed');
    res.locals.user = user;
    next();
  };
}

export const currentUser = (res: Response) => res.locals.user as UserDoc;

/** A simple per-address limit. Held in memory: replace with a shared store when there is more than one server. */
export function limitPerIp(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, { count: number; until: number }>();
  return (req, _res, next) => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
    const key = req.ip ?? 'unknown';
    const entry = hits.get(key);
    if (!entry || entry.until < now) hits.set(key, { count: 1, until: now + windowMs });
    else if (++entry.count > max) throw new HttpError(429, 'slow_down');
    next();
  };
}
