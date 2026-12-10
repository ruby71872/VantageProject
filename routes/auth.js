import express from 'express';
import { query } from '../database/postgres.js';
import { hashPassword, verifyPassword } from '../database/passwords.js';
import { clearSession, createSession, requireAuth } from '../middleware/auth.js';
import { createMediaUrl } from '../storage/supabase.js';

const router = express.Router();

export function validateFullName(name) {
  if (typeof name !== 'string') return { valid: false, error: 'Full name is required.' };
  const cleaned = name.trim().replace(/\s+/g, ' ');
  if (cleaned.length < 2 || cleaned.length > 60) {
    return { valid: false, error: 'Full name must be between 2 and 60 characters.' };
  }
  if (!/^[A-Za-z ]+$/.test(cleaned)) {
    return {
      valid: false,
      error: 'Full name must contain alphabets and spaces only (no numbers or special characters).',
    };
  }
  return { valid: true, value: cleaned };
}

export function validateUsername(username) {
  if (typeof username !== 'string') return { valid: false, error: 'Username is required.' };
  const cleaned = username.trim().toLowerCase();
  if (!/^[a-z0-9._]{3,30}$/.test(cleaned)) {
    return {
      valid: false,
      error: 'Username must be 3–30 characters using letters, numbers, periods, or underscores only.',
    };
  }
  if (cleaned.startsWith('.') || cleaned.endsWith('.') || cleaned.includes('..')) {
    return { valid: false, error: 'Username cannot start, end, or repeat consecutive periods.' };
  }
  return { valid: true, value: cleaned };
}

export function validateEmail(email) {
  if (typeof email !== 'string') return { valid: false, error: 'Email address is required.' };
  const cleaned = email.trim().toLowerCase();
  if (cleaned.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleaned)) {
    return { valid: false, error: 'Please enter a valid email address.' };
  }
  return { valid: true, value: cleaned };
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
    return { valid: false, error: 'Password must be between 6 and 128 characters.' };
  }
  return { valid: true, value: password };
}

async function getUserPayload(userRow) {
  const { rows: [stats] } = await query(`
    SELECT
      (SELECT COUNT(*)::int FROM posts WHERE user_id = $1) AS "postsCount",
      (SELECT COUNT(*)::int FROM followers WHERE following_id = $1) AS "followersCount",
      (SELECT COUNT(*)::int FROM followers WHERE follower_id = $1) AS "followingCount",
      (SELECT COUNT(*)::int FROM notifications WHERE user_id = $1 AND is_read = false) AS "unreadNotifications",
      (SELECT COUNT(*)::int FROM messages WHERE receiver_id = $1 AND is_read = false) AS "unreadMessages"
  `, [userRow.id]);

  return {
    id: userRow.id,
    fullName: userRow.full_name,
    username: userRow.username,
    email: userRow.email,
    bio: userRow.bio || '',
    avatarUrl: await createMediaUrl(userRow.avatar_url || ''),
    createdAt: userRow.created_at,
    postsCount: stats.postsCount,
    followersCount: stats.followersCount,
    followingCount: stats.followingCount,
    unreadNotifications: stats.unreadNotifications,
    unreadMessages: stats.unreadMessages,
  };
}

router.post('/register', async (req, res, next) => {
  try {
  const nameCheck = validateFullName(req.body?.fullName);
  if (!nameCheck.valid) return res.status(400).json({ error: nameCheck.error });

  const usernameCheck = validateUsername(req.body?.username);
  if (!usernameCheck.valid) return res.status(400).json({ error: usernameCheck.error });

  const emailCheck = validateEmail(req.body?.email);
  if (!emailCheck.valid) return res.status(400).json({ error: emailCheck.error });

  const passwordCheck = validatePassword(req.body?.password);
  if (!passwordCheck.valid) return res.status(400).json({ error: passwordCheck.error });

  const { rows: existingUsernames } = await query('SELECT id FROM users WHERE lower(username) = $1', [usernameCheck.value]);
  const existingUsername = existingUsernames[0];
  if (existingUsername) {
    return res.status(409).json({ error: 'That username is already taken. Please choose another.' });
  }

  const { rows: existingEmails } = await query('SELECT id FROM users WHERE lower(email) = $1', [emailCheck.value]);
  const existingEmail = existingEmails[0];
  if (existingEmail) {
    return res.status(409).json({ error: 'An account with this email address already exists.' });
  }

  const passwordHash = hashPassword(passwordCheck.value);

  const { rows: [user] } = await query(`
    INSERT INTO users (full_name, username, email, password_hash, bio, avatar_url)
    VALUES ($1, $2, $3, $4, '', '') RETURNING *
  `, [nameCheck.value, usernameCheck.value, emailCheck.value, passwordHash]);
  await createSession(user.id, req, res);

  return res.status(201).json({
    message: 'Account created successfully.',
    user: await getUserPayload(user),
  });
  } catch (error) { next(error); }
});

router.post('/login', async (req, res, next) => {
  try {
  const identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!identifier || !password) {
    return res.status(400).json({ error: 'Username or email and password are required.' });
  }

  const { rows: [user] } = await query(`SELECT * FROM users WHERE lower(username) = $1 OR lower(email) = $1 LIMIT 1`, [identifier]);

  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid username/email or password.' });
  }

  await createSession(user.id, req, res);

  return res.json({
    message: 'Signed in successfully.',
    user: await getUserPayload(user),
  });
  } catch (error) { next(error); }
});

router.post('/logout', async (req, res, next) => {
  try { await clearSession(req, res);
  return res.json({ message: 'Signed out successfully.' });
  } catch (error) { next(error); }
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
  const { rows: [user] } = await query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  if (!user) {
    return res.status(401).json({ error: 'Account not found.' });
  }
  return res.json({ user: await getUserPayload(user) });
  } catch (error) { next(error); }
});

export default router;
