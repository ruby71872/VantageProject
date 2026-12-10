import express from 'express';
import { query } from '../database/postgres.js';
import { requireAuth } from '../middleware/auth.js';
import { sendToUser } from '../realtime/socket.js';
import { createMediaUrl } from '../storage/supabase.js';

const router = express.Router();
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

router.get('/', requireAuth, asyncRoute(async (req, res) => {
  const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
  const conditions = { mentions: "AND n.type='mention'", messages: "AND n.type='message'", activity: "AND n.type IN ('follow','like','comment','reply')" };
  const typeClause = conditions[filter] || '';
  const { rows } = await query(`SELECT n.id,n.type,n.post_id AS "postId",n.comment_id AS "commentId",
    n.conversation_id AS "conversationId",n.message_id AS "messageId",n.message,n.is_read AS "isRead",
    n.created_at AS "createdAt",actor.id AS "actorId",actor.username AS "actorUsername",
    actor.full_name AS "actorFullName",actor.avatar_url AS "actorAvatarUrl",p.image_url AS "postImageUrl"
    FROM notifications n JOIN users actor ON actor.id=n.actor_id LEFT JOIN posts p ON p.id=n.post_id
    WHERE n.user_id=$1 ${typeClause} ORDER BY n.created_at DESC,n.id DESC LIMIT 80`, [req.user.id]);
  const { rows: [counts] } = await query(`SELECT COUNT(*) FILTER(WHERE is_read=false)::int AS "unreadCount",
    COUNT(*) FILTER(WHERE is_read=false AND type='mention')::int AS "unreadMentions",
    COUNT(*) FILTER(WHERE is_read=false AND type='message')::int AS "unreadMessagesNotifs"
    FROM notifications WHERE user_id=$1`, [req.user.id]);
  const notifications = await Promise.all(rows.map(async (row) => ({ ...row, actorAvatarUrl: await createMediaUrl(row.actorAvatarUrl), postImageUrl: await createMediaUrl(row.postImageUrl) })));
  return res.json({ notifications, unreadCount: counts.unreadCount, unreadMentions: counts.unreadMentions, unreadMessagesNotifs: counts.unreadMessagesNotifs });
}));

router.get('/unread-count', requireAuth, asyncRoute(async (req, res) => {
  const [{ rows: [n] }, { rows: [m] }] = await Promise.all([
    query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [req.user.id]),
    query('SELECT COUNT(*)::int AS count FROM messages WHERE receiver_id=$1 AND is_read=false', [req.user.id]),
  ]);
  return res.json({ unreadCount: n.count, unreadMessagesCount: m.count });
}));

router.put('/read-all', requireAuth, asyncRoute(async (req, res) => {
  const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
  const typeClause = filter === 'mentions' ? "AND type='mention'" : filter === 'messages' ? "AND type='message'" : '';
  await query(`UPDATE notifications SET is_read=true WHERE user_id=$1 AND is_read=false ${typeClause}`, [req.user.id]);
  const { rows: [row] } = await query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [req.user.id]);
  sendToUser(req.user.id, 'notifications:unread', { unreadCount: row.count });
  return res.json({ unreadCount: row.count });
}));

router.put('/:id/read', requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid notification ID.' });
  const { rows: [notification] } = await query('SELECT id,user_id FROM notifications WHERE id=$1', [id]);
  if (!notification) return res.status(404).json({ error: 'Notification not found.' });
  if (Number(notification.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'Access denied.' });
  await query('UPDATE notifications SET is_read=true WHERE id=$1', [id]);
  const { rows: [row] } = await query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [req.user.id]);
  sendToUser(req.user.id, 'notifications:unread', { unreadCount: row.count });
  return res.json({ unreadCount: row.count });
}));

export default router;
