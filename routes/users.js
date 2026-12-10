import express from 'express';
import { query, withTransaction } from '../database/postgres.js';
import { hashPassword, verifyPassword } from '../database/passwords.js';
import { clearSession, requireAuth } from '../middleware/auth.js';
import { uploadImage, verifyImageMagicBytes } from '../middleware/upload.js';
import { uploadMedia, createMediaUrl, deleteMedia, mediaObjectKey } from '../storage/supabase.js';
import { validateFullName, validatePassword, validateUsername } from './auth.js';
import { attachComments } from './posts.js';
import { isUserOnline, sendToUser } from '../realtime/socket.js';

const router = express.Router();
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const escapeLike = (value) => value.replace(/[\\%_]/g, '\\$&');

router.get('/suggested', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await query(`SELECT u.id,u.full_name AS "fullName",u.username,u.bio,u.avatar_url AS "avatarUrl",
    (SELECT COUNT(*)::int FROM followers WHERE following_id=u.id) AS "followersCount",
    (SELECT COUNT(*)::int FROM posts WHERE user_id=u.id) AS "postsCount",false AS "isFollowing"
    FROM users u WHERE u.id<>$1 AND NOT EXISTS(SELECT 1 FROM followers f WHERE f.follower_id=$1 AND f.following_id=u.id)
    ORDER BY "followersCount" DESC,u.created_at DESC LIMIT 6`, [req.user.id]);
  return res.json({ users: await Promise.all(rows.map(async (u) => ({ ...u, avatarUrl: await createMediaUrl(u.avatarUrl) }))) });
}));

router.get('/search', requireAuth, asyncRoute(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const params = [req.user.id];
  let where = 'u.id<>$1';
  let limit = 20;
  let order = '"followersCount" DESC,u.created_at DESC';
  if (q) {
    const pattern = `%${escapeLike(q)}%`;
    params.push(pattern, pattern, q.toLowerCase(), `${escapeLike(q)}%`);
    where = `(u.username ILIKE $2 ESCAPE '\\' OR u.full_name ILIKE $3 ESCAPE '\\')`;
    order = `CASE WHEN u.username=$4 THEN 0 WHEN u.username ILIKE $5 ESCAPE '\\' THEN 1 ELSE 2 END,"followersCount" DESC`;
    limit = 25;
  }
  const { rows } = await query(`SELECT u.id,u.full_name AS "fullName",u.username,u.bio,u.avatar_url AS "avatarUrl",
    (SELECT COUNT(*)::int FROM followers WHERE following_id=u.id) AS "followersCount",
    (SELECT COUNT(*)::int FROM posts WHERE user_id=u.id) AS "postsCount",
    EXISTS(SELECT 1 FROM followers f WHERE f.follower_id=$1 AND f.following_id=u.id) AS "isFollowing"
    FROM users u WHERE ${where} ORDER BY ${order} LIMIT ${limit}`, params);
  return res.json({ users: await Promise.all(rows.map(async (u) => ({ ...u, avatarUrl: await createMediaUrl(u.avatarUrl) }))) });
}));

router.get('/mention-suggest', requireAuth, asyncRoute(async (req, res) => {
  const cleanQ = (typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '').replace(/^@/, '');
  const params = cleanQ ? [`%${escapeLike(cleanQ)}%`, `${escapeLike(cleanQ)}%`] : [req.user.id];
  const sql = cleanQ
    ? `SELECT id,full_name AS "fullName",username,avatar_url AS "avatarUrl" FROM users WHERE username ILIKE $1 ESCAPE '\\' OR full_name ILIKE $1 ESCAPE '\\' ORDER BY CASE WHEN username ILIKE $2 ESCAPE '\\' THEN 0 ELSE 1 END,username LIMIT 6`
    : `SELECT u.id,u.full_name AS "fullName",u.username,u.avatar_url AS "avatarUrl" FROM users u WHERE u.id<>$1 ORDER BY EXISTS(SELECT 1 FROM followers f WHERE f.follower_id=$1 AND f.following_id=u.id) DESC,u.username LIMIT 6`;
  const { rows } = await query(sql, params);
  return res.json({ users: await Promise.all(rows.map(async (u) => ({ ...u, avatarUrl: await createMediaUrl(u.avatarUrl) }))) });
}));

router.put('/profile', requireAuth, uploadImage.single('avatar'), asyncRoute(async (req, res) => {
  const { rows: [current] } = await query('SELECT * FROM users WHERE id=$1', [req.user.id]);
  if (!current) return res.status(404).json({ error: 'User not found.' });
  if (req.file && !verifyImageMagicBytes(req.file)) return res.status(400).json({ error: 'Uploaded file is not a valid image.' });
  const name = validateFullName(req.body?.fullName ?? current.full_name);
  if (!name.valid) return res.status(400).json({ error: name.error });
  const username = validateUsername(req.body?.username ?? current.username);
  if (!username.valid) return res.status(400).json({ error: username.error });
  const bio = typeof req.body?.bio === 'string' ? req.body.bio.trim() : current.bio || '';
  if (bio.length > 300) return res.status(400).json({ error: 'Bio must be 300 characters or fewer.' });
  const { rows: [duplicate] } = await query('SELECT id FROM users WHERE lower(username)=lower($1) AND id<>$2', [username.value, req.user.id]);
  if (duplicate) return res.status(409).json({ error: 'That username is already taken.' });
  let avatarKey = current.avatar_url || '';
  if (req.file) avatarKey = await uploadMedia(req.file, 'avatars');
  else if (req.body?.removeAvatar === 'true' || req.body?.removeAvatar === true) avatarKey = '';
  const { rows: [updated] } = await query(`UPDATE users SET full_name=$1,username=$2,bio=$3,avatar_url=$4 WHERE id=$5 RETURNING *`, [name.value, username.value, bio, avatarKey, req.user.id]);
  if (current.avatar_url && current.avatar_url !== avatarKey) await deleteMedia(mediaObjectKey(current.avatar_url));
  const { rows: [stats] } = await query(`SELECT (SELECT COUNT(*)::int FROM posts WHERE user_id=$1) AS "postsCount",
    (SELECT COUNT(*)::int FROM followers WHERE following_id=$1) AS "followersCount",
    (SELECT COUNT(*)::int FROM followers WHERE follower_id=$1) AS "followingCount",
    (SELECT COUNT(*)::int FROM notifications WHERE user_id=$1 AND is_read=false) AS "unreadNotifications"`, [updated.id]);
  return res.json({ message: 'Profile updated successfully.', user: { id: updated.id, fullName: updated.full_name, username: updated.username, email: updated.email, bio: updated.bio || '', avatarUrl: await createMediaUrl(updated.avatar_url), createdAt: updated.created_at, ...stats } });
}));

router.put('/password', requireAuth, asyncRoute(async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const check = validatePassword(req.body?.newPassword);
  if (!currentPassword) return res.status(400).json({ error: 'Current password is required.' });
  if (!check.valid) return res.status(400).json({ error: check.error });
  const { rows: [user] } = await query('SELECT id,password_hash FROM users WHERE id=$1', [req.user.id]);
  if (!user || !verifyPassword(currentPassword, user.password_hash)) return res.status(401).json({ error: 'Current password is incorrect.' });
  await query('UPDATE users SET password_hash=$1 WHERE id=$2', [hashPassword(check.value), req.user.id]);
  return res.json({ message: 'Password updated successfully.' });
}));

router.delete('/account', requireAuth, asyncRoute(async (req, res) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) return res.status(400).json({ error: 'Please enter your password to confirm account deletion.' });
  const { rows: [user] } = await query('SELECT id,password_hash,avatar_url FROM users WHERE id=$1', [req.user.id]);
  if (!user || !verifyPassword(password, user.password_hash)) return res.status(401).json({ error: 'Incorrect password.' });
  const { rows: posts } = await query('SELECT image_url FROM posts WHERE user_id=$1', [req.user.id]);
  await query('DELETE FROM users WHERE id=$1', [req.user.id]);
  await Promise.all([user.avatar_url, ...posts.map((p) => p.image_url)].filter(Boolean).map((key) => deleteMedia(mediaObjectKey(key)).catch((e) => console.error('Storage cleanup failed:', e))));
  await clearSession(req, res);
  return res.json({ message: 'Your account has been permanently deleted.' });
}));

router.post('/:id/follow', requireAuth, asyncRoute(async (req, res) => {
  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: 'Invalid user ID.' });
  if (targetId === Number(req.user.id)) return res.status(400).json({ error: 'You cannot follow yourself.' });
  const { rows: [target] } = await query('SELECT id FROM users WHERE id=$1', [targetId]);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  const result = await withTransaction(async (client) => {
    const { rows: [existing] } = await client.query('SELECT id FROM followers WHERE follower_id=$1 AND following_id=$2 FOR UPDATE', [req.user.id, targetId]);
    if (existing) { await client.query('DELETE FROM followers WHERE id=$1', [existing.id]); return false; }
    await client.query('INSERT INTO followers(follower_id,following_id) VALUES($1,$2) ON CONFLICT(follower_id,following_id) DO NOTHING', [req.user.id, targetId]);
    await client.query(`INSERT INTO notifications(user_id,actor_id,type,message) VALUES($1,$2,'follow',$3)
      ON CONFLICT DO NOTHING`, [targetId, req.user.id, `${req.user.fullName} started following you.`]);
    return true;
  });
  const [{ rows: [followers] }, { rows: [following] }, { rows: [unread] }] = await Promise.all([
    query('SELECT COUNT(*)::int AS count FROM followers WHERE following_id=$1', [targetId]),
    query('SELECT COUNT(*)::int AS count FROM followers WHERE follower_id=$1', [targetId]),
    query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [targetId]),
  ]);
  if (result) sendToUser(targetId, 'notification:new', { unreadCount: unread.count });
  return res.json({ following: result, followersCount: followers.count, followingCount: following.count });
}));

async function listFollowUsers(req, res, mode) {
  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) return res.status(400).json({ error: 'Invalid user ID.' });
  const followerMode = mode === 'followers';
  const joinField = followerMode ? 'f.follower_id' : 'f.following_id';
  const whereField = followerMode ? 'f.following_id' : 'f.follower_id';
  const { rows } = await query(`SELECT u.id,u.full_name AS "fullName",u.username,u.avatar_url AS "avatarUrl",u.bio,
    EXISTS(SELECT 1 FROM followers f2 WHERE f2.follower_id=$1 AND f2.following_id=u.id) AS "isFollowing"
    FROM followers f JOIN users u ON u.id=${joinField} WHERE ${whereField}=$2 ORDER BY f.created_at DESC`, [req.user.id, targetId]);
  return res.json({ users: await Promise.all(rows.map(async (u) => ({ ...u, avatarUrl: await createMediaUrl(u.avatarUrl) }))) });
}
router.get('/:id/followers', requireAuth, asyncRoute((req, res) => listFollowUsers(req, res, 'followers')));
router.get('/:id/following', requireAuth, asyncRoute((req, res) => listFollowUsers(req, res, 'following')));

router.get('/:username', requireAuth, asyncRoute(async (req, res) => {
  const username = (req.params.username || '').trim().toLowerCase();
  const { rows: [profile] } = await query(`SELECT u.id,u.full_name AS "fullName",u.username,u.bio,u.avatar_url AS "avatarUrl",
    u.last_seen AS "lastSeen",u.created_at AS "createdAt",(SELECT COUNT(*)::int FROM posts WHERE user_id=u.id) AS "postsCount",
    (SELECT COUNT(*)::int FROM followers WHERE following_id=u.id) AS "followersCount",
    (SELECT COUNT(*)::int FROM followers WHERE follower_id=u.id) AS "followingCount",
    EXISTS(SELECT 1 FROM followers WHERE follower_id=$1 AND following_id=u.id) AS "isFollowing"
    FROM users u WHERE lower(u.username)=lower($2)`, [req.user.id, username]);
  if (!profile) return res.status(404).json({ error: 'Profile not found.' });
  const { rows } = await query(`SELECT p.id,p.user_id AS "userId",p.image_url AS "imageUrl",p.caption,p.created_at AS "createdAt",p.updated_at AS "updatedAt",
    u.full_name AS "authorFullName",u.username AS "authorUsername",u.avatar_url AS "authorAvatarUrl",
    (SELECT COUNT(*)::int FROM likes WHERE post_id=p.id) AS "likesCount",
    (SELECT COUNT(*)::int FROM comments WHERE post_id=p.id) AS "commentsCount",
    EXISTS(SELECT 1 FROM likes WHERE post_id=p.id AND user_id=$1) AS "isLiked"
    FROM posts p JOIN users u ON u.id=p.user_id WHERE p.user_id=$2 ORDER BY p.created_at DESC,p.id DESC`, [req.user.id, profile.id]);
  const enriched = await attachComments(rows, req.user.id);
  const posts = await Promise.all(enriched.map(async (p) => ({ ...p, imageUrl: await createMediaUrl(p.imageUrl), authorAvatarUrl: await createMediaUrl(p.authorAvatarUrl) })));
  return res.json({ profile: { ...profile, avatarUrl: await createMediaUrl(profile.avatarUrl), isOnline: isUserOnline(profile.id), isOwnProfile: Number(profile.id) === Number(req.user.id), isFollowing: Boolean(profile.isFollowing) }, posts });
}));

export default router;
