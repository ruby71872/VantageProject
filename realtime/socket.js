import { WebSocket, WebSocketServer } from 'ws';
import { query } from '../database/postgres.js';
import { authenticateRequestToken } from '../middleware/auth.js';

const userSockets = new Map();
export function isUserOnline(userId) {
  const sockets = userSockets.get(Number(userId));
  return Boolean(sockets?.size);
}
export function sendToUser(userId, type, payload = {}) {
  const sockets = userSockets.get(Number(userId));
  if (!sockets) return;
  const message = JSON.stringify({ type, payload });
  for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(message);
}
export function broadcastToAll(type, payload = {}) {
  const message = JSON.stringify({ type, payload });
  for (const sockets of userSockets.values()) for (const socket of sockets) {
    if (socket.readyState === WebSocket.OPEN) socket.send(message);
  }
}
export async function broadcastPresence(userId, isOnline) {
  const { rows: [row] } = await query('SELECT last_seen FROM users WHERE id=$1', [userId]);
  const message = JSON.stringify({ type: 'presence:update', payload: {
    userId, isOnline, lastSeen: row?.last_seen || new Date().toISOString(),
  }});
  for (const sockets of userSockets.values()) for (const socket of sockets) {
    if (socket.readyState === WebSocket.OPEN) socket.send(message);
  }
}

async function markPendingMessagesDelivered(userId) {
  const { rows } = await query(`UPDATE messages SET status='delivered'
    WHERE receiver_id=$1 AND status='sent'
    RETURNING id,conversation_id AS "conversationId",sender_id AS "senderId"`, [userId]);
  const grouped = new Map();
  for (const row of rows) {
    const key = `${row.senderId}:${row.conversationId}`;
    if (!grouped.has(key)) grouped.set(key, { senderId: row.senderId, conversationId: row.conversationId, messageIds: [] });
    grouped.get(key).messageIds.push(row.id);
  }
  for (const item of grouped.values()) sendToUser(item.senderId, 'message:status', {
    conversationId: item.conversationId, messageIds: item.messageIds, status: 'delivered',
  });
}

export async function markConversationSeen(conversationId, viewerId) {
  const { rows: [conversation] } = await query('SELECT id,user1_id,user2_id FROM conversations WHERE id=$1', [conversationId]);
  if (!conversation || (Number(conversation.user1_id) !== Number(viewerId) && Number(conversation.user2_id) !== Number(viewerId))) return null;
  const otherUserId = Number(conversation.user1_id) === Number(viewerId) ? conversation.user2_id : conversation.user1_id;
  const { rows: changed } = await query(`UPDATE messages SET is_read=true,status='seen',seen_at=COALESCE(seen_at,now())
    WHERE conversation_id=$1 AND receiver_id=$2 AND (is_read=false OR status<>'seen') RETURNING id`, [conversationId, viewerId]);
  const seenAt = new Date().toISOString();
  if (changed.length) sendToUser(otherUserId, 'message:status', {
    conversationId, messageIds: changed.map((row) => row.id), status: 'seen', seenAt,
  });
  const { rowCount: notificationChanges } = await query(`UPDATE notifications SET is_read=true
    WHERE user_id=$1 AND type='message' AND conversation_id=$2 AND is_read=false`, [viewerId, conversationId]);
  const [{ rows: [messageCount] }, { rows: [notificationCount] }] = await Promise.all([
    query('SELECT COUNT(*)::int AS count FROM messages WHERE receiver_id=$1 AND is_read=false', [viewerId]),
    query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [viewerId]),
  ]);
  sendToUser(viewerId, 'dm:unread', { unreadMessagesCount: messageCount.count });
  if (notificationChanges) sendToUser(viewerId, 'notifications:unread', { unreadCount: notificationCount.count });
  return { unreadMessagesCount: messageCount.count, unreadNotifications: notificationCount.count, seenCount: changed.length };
}

export function initWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', async (ws, req) => {
    try {
      const session = await authenticateRequestToken(req);
      if (!session) return ws.close(4001, 'Unauthorized');
      const userId = Number(session.user.id);
      ws.userId = userId;
      ws.isAlive = true;
      const onlineBefore = isUserOnline(userId);
      if (!userSockets.has(userId)) userSockets.set(userId, new Set());
      userSockets.get(userId).add(ws);
      await query('UPDATE users SET last_seen=now() WHERE id=$1', [userId]);
      if (!onlineBefore) await broadcastPresence(userId, true);
      await markPendingMessagesDelivered(userId);
      ws.send(JSON.stringify({ type: 'ws:ready', payload: { userId, onlineUserIds: [...userSockets.keys()] }}));

      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('message', async (raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          const { type, payload } = parsed || {};
          if (!type || !payload) return;
          const conversationId = Number(payload.conversationId);
          if (!Number.isInteger(conversationId) || conversationId <= 0) return;
          if (type === 'typing:start' || type === 'typing:stop') {
            const { rows: [conv] } = await query('SELECT user1_id,user2_id FROM conversations WHERE id=$1', [conversationId]);
            if (!conv || (Number(conv.user1_id) !== userId && Number(conv.user2_id) !== userId)) return;
            const other = Number(conv.user1_id) === userId ? conv.user2_id : conv.user1_id;
            sendToUser(other, 'typing:update', { conversationId, userId, isTyping: type === 'typing:start' });
          } else if (type === 'message:seen') {
            await markConversationSeen(conversationId, userId);
          }
        } catch (error) { console.error('WebSocket message error:', error); }
      });
      ws.on('close', async () => {
        const sockets = userSockets.get(userId);
        if (!sockets) return;
        sockets.delete(ws);
        if (!sockets.size) {
          userSockets.delete(userId);
          try {
            await query('UPDATE users SET last_seen=now() WHERE id=$1', [userId]);
            await broadcastPresence(userId, false);
          } catch (error) { console.error('Presence update failed:', error); }
        }
      });
    } catch (error) {
      console.error('WebSocket connection failed:', error);
      ws.close(1011, 'Connection error');
    }
  });

  const heartbeat = setInterval(() => {
    for (const sockets of userSockets.values()) for (const ws of sockets) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25_000);
  wss.on('close', () => clearInterval(heartbeat));
  return wss;
}
