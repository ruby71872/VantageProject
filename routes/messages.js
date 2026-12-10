import express from 'express';
import { query, withTransaction } from '../database/postgres.js';
import { requireAuth } from '../middleware/auth.js';
import { uploadImage, verifyImageMagicBytes } from '../middleware/upload.js';
import { uploadMedia, createMediaUrl, deleteMedia } from '../storage/supabase.js';
import { isUserOnline, markConversationSeen, sendToUser } from '../realtime/socket.js';

const router = express.Router();
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const rawMessageSql = `SELECT id,conversation_id AS "conversationId",sender_id AS "senderId",receiver_id AS "receiverId",
  content,image_url AS "imageUrl",status,is_read AS "isRead",seen_at AS "seenAt",
  reply_to_message_id AS "replyToMessageId",is_forwarded AS "isForwarded",created_at AS "createdAt" FROM messages`;

async function getRawMessageById(id) {
  const { rows: [message] } = await query(`${rawMessageSql} WHERE id=$1`, [id]);
  return message || null;
}

async function buildMessageDetails(message, viewerId) {
  if (!message) return null;
  let replyToMessage = null;
  if (message.replyToMessageId) {
    const { rows: [quoted] } = await query(`SELECT m.id,m.sender_id AS "senderId",m.content,m.image_url AS "imageUrl",
      u.username AS "senderUsername",u.full_name AS "senderFullName" FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.id=$1`, [message.replyToMessageId]);
    if (quoted) replyToMessage = { ...quoted, imageUrl: await createMediaUrl(quoted.imageUrl) };
  }
  const { rows: [star] } = viewerId ? await query('SELECT id FROM starred_messages WHERE message_id=$1 AND user_id=$2', [message.id, viewerId]) : { rows: [] };
  return {
    ...message,
    imageUrl: await createMediaUrl(message.imageUrl),
    isRead: Boolean(message.isRead),
    isForwarded: Boolean(message.isForwarded),
    replyToMessageId: message.replyToMessageId || null,
    replyToMessage,
    isStarred: Boolean(star),
    isOwn: viewerId ? Number(message.senderId) === Number(viewerId) : false,
  };
}

async function formatConversationRow(row, viewerId) {
  const otherId = Number(row.user1_id) === Number(viewerId) ? row.user2_id : row.user1_id;
  const [{ rows: [other] }, { rows: [last] }, { rows: [unread] }] = await Promise.all([
    query('SELECT id,full_name AS "fullName",username,avatar_url AS "avatarUrl",last_seen AS "lastSeen" FROM users WHERE id=$1', [otherId]),
    query(`${rawMessageSql} WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [row.id]),
    query('SELECT COUNT(*)::int AS count FROM messages WHERE conversation_id=$1 AND receiver_id=$2 AND is_read=false', [row.id, viewerId]),
  ]);
  return {
    id: row.id,
    updatedAt: row.updated_at,
    participant: other ? { ...other, avatarUrl: await createMediaUrl(other.avatarUrl), isOnline: isUserOnline(other.id) } : null,
    lastMessage: last ? await buildMessageDetails(last, viewerId) : null,
    unreadCount: unread.count,
  };
}

async function upsertMessageNotification(client, receiverId, sender, conversationId, messageId, content, imageUrl) {
  const safeContent = String(content || '');
  const preview = imageUrl && !safeContent
    ? `${sender.fullName} sent you a photo.`
    : `${sender.fullName} sent you a message: "${safeContent.slice(0, 60)}${safeContent.length > 60 ? '...' : ''}"`;
  const { rows: [existing] } = await client.query(`SELECT id FROM notifications
    WHERE user_id=$1 AND actor_id=$2 AND type='message' AND conversation_id=$3 AND is_read=false LIMIT 1`,
  [receiverId, sender.id, conversationId]);
  if (existing) {
    await client.query('UPDATE notifications SET message=$1,message_id=$2,created_at=now() WHERE id=$3', [preview, messageId, existing.id]);
  } else {
    await client.query(`INSERT INTO notifications(user_id,actor_id,type,conversation_id,message_id,message)
      VALUES($1,$2,'message',$3,$4,$5)`, [receiverId, sender.id, conversationId, messageId, preview]);
  }
}

async function notifyNewMessage(sender, receiverId, conversation, messageId) {
  const raw = await getRawMessageById(messageId);
  const receiverPayload = await buildMessageDetails(raw, receiverId);
  const senderPayload = await buildMessageDetails(raw, sender.id);
  const [convForReceiver, convForSender, unreadMessages, unreadNotifications] = await Promise.all([
    formatConversationRow(conversation, receiverId),
    formatConversationRow(conversation, sender.id),
    query('SELECT COUNT(*)::int AS count FROM messages WHERE receiver_id=$1 AND is_read=false', [receiverId]),
    query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [receiverId]),
  ]);
  sendToUser(receiverId, 'message:new', {
    message: receiverPayload, conversation: convForReceiver,
    sender: { id: sender.id, username: sender.username, fullName: sender.fullName, avatarUrl: sender.avatarUrl, isOnline: true },
    unreadMessagesCount: unreadMessages.rows[0].count,
  });
  sendToUser(receiverId, 'dm:unread', { unreadMessagesCount: unreadMessages.rows[0].count });
  sendToUser(receiverId, 'notification:new', { unreadCount: unreadNotifications.rows[0].count });
  sendToUser(sender.id, 'message:new', { message: senderPayload, conversation: convForSender });
  return senderPayload;
}

router.get('/unread-count', requireAuth, asyncRoute(async (req, res) => {
  const { rows: [row] } = await query('SELECT COUNT(*)::int AS count FROM messages WHERE receiver_id=$1 AND is_read=false', [req.user.id]);
  return res.json({ unreadMessagesCount: row.count });
}));

router.get('/starred', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await query(`SELECT m.id,m.conversation_id AS "conversationId",m.sender_id AS "senderId",m.receiver_id AS "receiverId",
    m.content,m.image_url AS "imageUrl",m.status,m.is_read AS "isRead",m.seen_at AS "seenAt",
    m.reply_to_message_id AS "replyToMessageId",m.is_forwarded AS "isForwarded",m.created_at AS "createdAt",
    sm.created_at AS "starredAt",u.username AS "senderUsername",u.full_name AS "senderFullName",u.avatar_url AS "senderAvatarUrl"
    FROM starred_messages sm JOIN messages m ON m.id=sm.message_id JOIN conversations c ON c.id=m.conversation_id
    JOIN users u ON u.id=m.sender_id WHERE sm.user_id=$1 AND (c.user1_id=$1 OR c.user2_id=$1)
    ORDER BY sm.created_at DESC LIMIT 100`, [req.user.id]);
  const messages = await Promise.all(rows.map(async (row) => ({
    ...await buildMessageDetails(row, req.user.id), starredAt: row.starredAt,
    senderUsername: row.senderUsername, senderFullName: row.senderFullName, senderAvatarUrl: await createMediaUrl(row.senderAvatarUrl),
  })));
  return res.json({ messages });
}));

router.get('/conversations', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await query('SELECT id,user1_id,user2_id,created_at,updated_at FROM conversations WHERE user1_id=$1 OR user2_id=$1 ORDER BY updated_at DESC,id DESC', [req.user.id]);
  const conversations = await Promise.all(rows.map((row) => formatConversationRow(row, req.user.id)));
  return res.json({ conversations: conversations.filter((row) => row.participant) });
}));

router.post('/conversations', requireAuth, asyncRoute(async (req, res) => {
  let target;
  if (req.body?.targetUserId) {
    const id = Number(req.body.targetUserId);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid target user ID.' });
    ({ rows: [target] } = await query('SELECT id FROM users WHERE id=$1', [id]));
  } else if (typeof req.body?.username === 'string') {
    ({ rows: [target] } = await query('SELECT id FROM users WHERE lower(username)=$1', [req.body.username.trim().toLowerCase()]));
  }
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (Number(target.id) === Number(req.user.id)) return res.status(400).json({ error: 'You cannot start a direct message conversation with yourself.' });
  const user1 = Math.min(Number(req.user.id), Number(target.id));
  const user2 = Math.max(Number(req.user.id), Number(target.id));
  const { rows: [conversation] } = await query(`INSERT INTO conversations(user1_id,user2_id) VALUES($1,$2)
    ON CONFLICT(user1_id,user2_id) DO UPDATE SET updated_at=conversations.updated_at RETURNING *`, [user1, user2]);
  return res.json({ conversation: await formatConversationRow(conversation, req.user.id) });
}));

router.get('/conversations/:id', requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid conversation ID.' });
  const { rows: [conversation] } = await query('SELECT * FROM conversations WHERE id=$1', [id]);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
  if (Number(conversation.user1_id) !== Number(req.user.id) && Number(conversation.user2_id) !== Number(req.user.id)) return res.status(403).json({ error: 'You do not have access to this conversation.' });
  const { rows } = await query(`${rawMessageSql} WHERE conversation_id=$1 ORDER BY created_at ASC,id ASC`, [id]);
  return res.json({ conversation: await formatConversationRow(conversation, req.user.id), messages: await Promise.all(rows.map((row) => buildMessageDetails(row, req.user.id))) });
}));

router.post('/conversations/:id/messages', requireAuth, uploadImage.single('image'), asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid conversation ID.' });
  const { rows: [conversation] } = await query('SELECT * FROM conversations WHERE id=$1', [id]);
  if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
  if (Number(conversation.user1_id) !== Number(req.user.id) && Number(conversation.user2_id) !== Number(req.user.id)) return res.status(403).json({ error: 'You do not have access to this conversation.' });
  if (req.file && !verifyImageMagicBytes(req.file)) return res.status(400).json({ error: 'Uploaded file is not a valid image.' });
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (content.length > 2000) return res.status(400).json({ error: 'Message cannot exceed 2,000 characters.' });
  if (!content && !req.file) return res.status(400).json({ error: 'Please enter a message or attach an image.' });
  let imageKey = '';
  if (req.file) imageKey = await uploadMedia(req.file, `messages/${id}`);
  try {
    let replyId = null;
    const candidate = Number(req.body?.replyToMessageId);
    if (Number.isSafeInteger(candidate) && candidate > 0) {
      const { rows: [reply] } = await query('SELECT id FROM messages WHERE id=$1 AND conversation_id=$2', [candidate, id]);
      if (reply) replyId = candidate;
    }
    const receiverId = Number(conversation.user1_id) === Number(req.user.id) ? conversation.user2_id : conversation.user1_id;
    const status = isUserOnline(receiverId) ? 'delivered' : 'sent';
    const inserted = await withTransaction(async (client) => {
      const { rows: [message] } = await client.query(`INSERT INTO messages(conversation_id,sender_id,receiver_id,content,image_url,status,reply_to_message_id)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [id, req.user.id, receiverId, content, imageKey, status, replyId]);
      await client.query('UPDATE conversations SET updated_at=now() WHERE id=$1', [id]);
      await upsertMessageNotification(client, receiverId, req.user, id, message.id, content, imageKey);
      return message;
    });
    const senderPayload = await notifyNewMessage(req.user, receiverId, conversation, inserted.id);
    return res.status(201).json({ message: senderPayload });
  } catch (error) {
    if (imageKey) await deleteMedia(imageKey).catch(() => {});
    throw error;
  }
}));

router.post('/:messageId/star', requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.messageId);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid message ID.' });
  const { rows: [message] } = await query('SELECT m.id,m.conversation_id,c.user1_id,c.user2_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=$1', [id]);
  if (!message) return res.status(404).json({ error: 'Message not found.' });
  if (Number(message.user1_id) !== Number(req.user.id) && Number(message.user2_id) !== Number(req.user.id)) return res.status(403).json({ error: 'You do not have access to this message.' });
  const { rows: [existing] } = await query('SELECT id FROM starred_messages WHERE message_id=$1 AND user_id=$2', [id, req.user.id]);
  if (existing) await query('DELETE FROM starred_messages WHERE id=$1', [existing.id]);
  else await query('INSERT INTO starred_messages(message_id,user_id) VALUES($1,$2) ON CONFLICT(message_id,user_id) DO NOTHING', [id, req.user.id]);
  return res.json({ messageId: id, conversationId: message.conversation_id, isStarred: !existing });
}));

router.post('/:messageId/forward', requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.messageId);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid message ID.' });
  const { rows: [source] } = await query('SELECT m.*,c.user1_id,c.user2_id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=$1', [id]);
  if (!source) return res.status(404).json({ error: 'Message not found.' });
  if (Number(source.user1_id) !== Number(req.user.id) && Number(source.user2_id) !== Number(req.user.id)) return res.status(403).json({ error: 'You do not have access to this message.' });
  let targetConversation;
  if (req.body?.targetConversationId) {
    const cid = Number(req.body.targetConversationId);
    ({ rows: [targetConversation] } = await query('SELECT * FROM conversations WHERE id=$1 AND (user1_id=$2 OR user2_id=$2)', [cid, req.user.id]));
    if (!targetConversation) return res.status(403).json({ error: 'Target conversation not found or access denied.' });
  } else if (req.body?.targetUserId) {
    const targetId = Number(req.body.targetUserId);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(req.user.id)) return res.status(400).json({ error: 'Invalid target user.' });
    const { rows: [target] } = await query('SELECT id FROM users WHERE id=$1', [targetId]);
    if (!target) return res.status(404).json({ error: 'Target user not found.' });
    const u1 = Math.min(Number(req.user.id), targetId); const u2 = Math.max(Number(req.user.id), targetId);
    ({ rows: [targetConversation] } = await query(`INSERT INTO conversations(user1_id,user2_id) VALUES($1,$2)
      ON CONFLICT(user1_id,user2_id) DO UPDATE SET updated_at=conversations.updated_at RETURNING *`, [u1,u2]));
  } else return res.status(400).json({ error: 'Please choose a recipient to forward to.' });
  const receiverId = Number(targetConversation.user1_id) === Number(req.user.id) ? targetConversation.user2_id : targetConversation.user1_id;
  const status = isUserOnline(receiverId) ? 'delivered' : 'sent';
  const inserted = await withTransaction(async (client) => {
    const { rows: [created] } = await client.query(`INSERT INTO messages(conversation_id,sender_id,receiver_id,content,image_url,status,is_forwarded)
      VALUES($1,$2,$3,$4,$5,$6,true) RETURNING id`, [targetConversation.id,req.user.id,receiverId,source.content || '',source.image_url || '',status]);
    await client.query('UPDATE conversations SET updated_at=now() WHERE id=$1', [targetConversation.id]);
    await upsertMessageNotification(client,receiverId,req.user,targetConversation.id,created.id,source.content || '',source.image_url || '');
    return created;
  });
  const message = await notifyNewMessage(req.user,receiverId,targetConversation,inserted.id);
  return res.status(201).json({ conversation: await formatConversationRow(targetConversation,req.user.id), message });
}));

router.put('/conversations/:id/seen', requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid conversation ID.' });
  const result = await markConversationSeen(id, req.user.id);
  if (!result) return res.status(403).json({ error: 'Conversation not found or access denied.' });
  return res.json(result);
}));

router.delete('/:messageId', requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.messageId);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid message ID.' });
  const { rows: [message] } = await query('SELECT * FROM messages WHERE id=$1', [id]);
  if (!message) return res.status(404).json({ error: 'Message not found.' });
  if (Number(message.sender_id) !== Number(req.user.id)) return res.status(403).json({ error: 'You can only delete your own messages.' });
  await query('DELETE FROM messages WHERE id=$1', [id]);
  if (message.image_url) {
    const { rows: [refs] } = await query('SELECT COUNT(*)::int AS count FROM messages WHERE image_url=$1', [message.image_url]);
    if (refs.count === 0) await deleteMedia(message.image_url).catch((error) => console.error('Media cleanup failed:', error));
  }
  const [{ rows: [last] }, { rows: [unread] }] = await Promise.all([
    query(`${rawMessageSql} WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [message.conversation_id]),
    query('SELECT COUNT(*)::int AS count FROM messages WHERE receiver_id=$1 AND is_read=false', [message.receiver_id]),
  ]);
  const deletePayload = { conversationId: message.conversation_id, messageId: id, lastMessage: last ? await buildMessageDetails(last, req.user.id) : null };
  sendToUser(message.receiver_id,'message:deleted',deletePayload);
  sendToUser(message.receiver_id,'dm:unread',{unreadMessagesCount:unread.count});
  sendToUser(req.user.id,'message:deleted',deletePayload);
  return res.json({ deleted: true, ...deletePayload });
}));

export default router;
