import crypto from 'crypto';
import { query } from '../database/postgres.js';
import { createMediaUrl } from '../storage/supabase.js';

const SESSION_COOKIE = 'vantage_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

export function parseCookies(req) {
  const header = req.headers.cookie;
  if (!header) return {};
  return Object.fromEntries(header.split(';').map((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return ['', ''];
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try { return [key, decodeURIComponent(value)]; } catch { return [key, value]; }
  }).filter(([key]) => key));
}

function buildCookieHeader(value, maxAgeSeconds, req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = req.secure || forwardedProto === 'https';
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', `Max-Age=${maxAgeSeconds}`];
  if (secure) parts.push('Secure', 'SameSite=None', 'Partitioned'); else parts.push('SameSite=Lax');
  return parts.join('; ');
}

export async function createSession(userId, req, res) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await query('INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,$3)', [userId, hashToken(rawToken), expiresAt]);
  res.setHeader('Set-Cookie', buildCookieHeader(rawToken, Math.floor(SESSION_TTL_MS / 1000), req));
  return rawToken;
}

export async function clearSession(req, res) {
  const rawToken = parseCookies(req)[SESSION_COOKIE];
  if (rawToken) await query('DELETE FROM sessions WHERE token_hash=$1', [hashToken(rawToken)]);
  res.setHeader('Set-Cookie', buildCookieHeader('', 0, req));
}

function extractToken(req) {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req)[SESSION_COOKIE] || null;
}

export function verifyCsrfProtection(req, res, next) {
  if (['GET','HEAD','OPTIONS'].includes(req.method)) return next();
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ') || req.headers['x-requested-with'] === 'Vantage') return next();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const origin = req.headers.origin;
  if (origin && host) {
    try { if (new URL(origin).host === host) return next(); } catch {}
  }
  return res.status(403).json({ error: 'Cross-site request validation failed.' });
}

export async function authenticateSessionToken(rawToken) {
  if (!rawToken) return null;
  const { rows } = await query(`SELECT s.id AS session_id,s.expires_at,u.id,u.full_name,u.username,u.email,u.bio,u.avatar_url,u.created_at
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1`, [hashToken(rawToken)]);
  const row = rows[0];
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await query('DELETE FROM sessions WHERE id=$1', [row.session_id]);
    return null;
  }
  return { sessionId: row.session_id, user: {
    id: Number(row.id), fullName: row.full_name, username: row.username, email: row.email,
    bio: row.bio || '', avatarUrl: await createMediaUrl(row.avatar_url || ''), createdAt: row.created_at,
  }};
}

export async function authenticateRequestToken(req) {
  return authenticateSessionToken(extractToken(req));
}

export async function requireAuth(req, res, next) {
  try {
    const session = await authenticateSessionToken(extractToken(req));
    if (!session) return res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
    req.user = session.user;
    req.sessionId = session.sessionId;
    return next();
  } catch (error) { return next(error); }
}
