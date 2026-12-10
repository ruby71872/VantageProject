import express from 'express';
import { query, withTransaction } from '../database/postgres.js';
import { requireAuth } from '../middleware/auth.js';
import { uploadImage, verifyImageMagicBytes } from '../middleware/upload.js';
import { uploadMedia, createMediaUrl, deleteMedia, mediaObjectKey } from '../storage/supabase.js';
import { broadcastToAll, sendToUser } from '../realtime/socket.js';

const router = express.Router();
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const idOk = (id) => Number.isInteger(id) && id > 0;

async function enrichPostMedia(posts) {
  return Promise.all(posts.map(async (p) => ({ ...p, imageUrl: await createMediaUrl(p.imageUrl), authorAvatarUrl: await createMediaUrl(p.authorAvatarUrl) })));
}

async function extractMentionedUsers(content) {
  const matches = content?.match(/@([a-zA-Z0-9._]{3,30})/g) || [];
  const names = [...new Set(matches.map((m) => m.slice(1).toLowerCase()).filter((u) => !u.startsWith('.') && !u.endsWith('.') && !u.includes('..')))];
  if (!names.length) return [];
  const { rows } = await query('SELECT id,username,full_name AS "fullName" FROM users WHERE lower(username)=ANY($1::text[])', [names]);
  return rows;
}

export async function attachComments(posts, currentUserId) {
  if (!posts.length) return [];
  const ids = posts.map((p) => p.id);
  const { rows: comments } = await query(`SELECT c.id,c.post_id AS "postId",c.user_id AS "userId",c.parent_comment_id AS "parentCommentId",
    c.content,c.created_at AS "createdAt",u.username AS "authorUsername",u.full_name AS "authorFullName",u.avatar_url AS "authorAvatarUrl"
    FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=ANY($1::bigint[]) ORDER BY c.created_at,c.id`, [ids]);
  const commentIds = comments.map((c) => c.id);
  const mentionsByComment = new Map();
  if (commentIds.length) {
    const { rows: mentions } = await query(`SELECT cm.comment_id AS "commentId",u.id AS "userId",u.username,u.full_name AS "fullName"
      FROM comment_mentions cm JOIN users u ON u.id=cm.mentioned_user_id WHERE cm.comment_id=ANY($1::bigint[])`, [commentIds]);
    for (const m of mentions) {
      if (!mentionsByComment.has(m.commentId)) mentionsByComment.set(m.commentId, []);
      mentionsByComment.get(m.commentId).push({ userId: m.userId, username: m.username, fullName: m.fullName });
    }
  }
  const grouped = new Map();
  for (const c of comments) {
    if (!grouped.has(c.postId)) grouped.set(c.postId, []);
    grouped.get(c.postId).push({ ...c, isOwner: Number(c.userId) === Number(currentUserId), mentions: mentionsByComment.get(c.id) || [], authorAvatarUrl: await createMediaUrl(c.authorAvatarUrl) });
  }
  return posts.map((p) => ({ ...p, isLiked: Boolean(p.isLiked), isOwner: Number(p.userId) === Number(currentUserId), comments: grouped.get(p.id) || [] }));
}

async function getCommentsForPost(postId, currentUserId) {
  const { rows } = await query(`SELECT c.id,c.post_id AS "postId",c.user_id AS "userId",c.parent_comment_id AS "parentCommentId",c.content,
    c.created_at AS "createdAt",u.username AS "authorUsername",u.full_name AS "authorFullName",u.avatar_url AS "authorAvatarUrl"
    FROM comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=$1 ORDER BY c.created_at,c.id`, [postId]);
  const ids = rows.map((r) => r.id);
  let mentionRows = [];
  if (ids.length) ({ rows: mentionRows } = await query(`SELECT cm.comment_id AS "commentId",u.id AS "userId",u.username,u.full_name AS "fullName"
    FROM comment_mentions cm JOIN users u ON u.id=cm.mentioned_user_id WHERE cm.comment_id=ANY($1::bigint[])`, [ids]));
  const map = new Map();
  for (const m of mentionRows) { if (!map.has(m.commentId)) map.set(m.commentId, []); map.get(m.commentId).push({ userId: m.userId, username: m.username, fullName: m.fullName }); }
  return Promise.all(rows.map(async (c) => ({ ...c, isOwner: Number(c.userId) === Number(currentUserId), mentions: map.get(c.id) || [], authorAvatarUrl: await createMediaUrl(c.authorAvatarUrl) })));
}

const postSelect = `SELECT p.id,p.user_id AS "userId",p.image_url AS "imageUrl",p.caption,p.created_at AS "createdAt",p.updated_at AS "updatedAt",
  u.full_name AS "authorFullName",u.username AS "authorUsername",u.avatar_url AS "authorAvatarUrl",
  (SELECT COUNT(*)::int FROM likes WHERE post_id=p.id) AS "likesCount",
  (SELECT COUNT(*)::int FROM comments WHERE post_id=p.id) AS "commentsCount",
  EXISTS(SELECT 1 FROM likes WHERE post_id=p.id AND user_id=$1) AS "isLiked" FROM posts p JOIN users u ON u.id=p.user_id`;

router.get('/feed', requireAuth, asyncRoute(async (req, res) => {
  const filter = req.query.filter === 'following' ? 'following' : 'all';
  const sql = filter === 'following'
    ? `${postSelect} WHERE p.user_id=$1 OR EXISTS(SELECT 1 FROM followers f WHERE f.follower_id=$1 AND f.following_id=p.user_id) ORDER BY p.created_at DESC,p.id DESC LIMIT 50`
    : `${postSelect} ORDER BY p.created_at DESC,p.id DESC LIMIT 50`;
  const { rows } = await query(sql, [req.user.id]);
  return res.json({ posts: await enrichPostMedia(await attachComments(rows, req.user.id)) });
}));

router.get('/explore', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await query(`${postSelect} ORDER BY (SELECT COUNT(*) FROM likes WHERE post_id=p.id)+(SELECT COUNT(*) FROM comments WHERE post_id=p.id) DESC,p.created_at DESC,p.id DESC LIMIT 60`, [req.user.id]);
  return res.json({ posts: await enrichPostMedia(await attachComments(rows, req.user.id)) });
}));

router.get('/:id/comments', requireAuth, asyncRoute(async (req, res) => {
  const postId = Number(req.params.id);
  if (!idOk(postId)) return res.status(400).json({ error: 'Invalid post ID.' });
  const { rows: [post] } = await query('SELECT id FROM posts WHERE id=$1', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found.' });
  const comments = await getCommentsForPost(postId, req.user.id);
  return res.json({ postId, comments, commentsCount: comments.length });
}));

router.get('/:id', requireAuth, asyncRoute(async (req, res) => {
  const postId = Number(req.params.id);
  if (!idOk(postId)) return res.status(400).json({ error: 'Invalid post ID.' });
  const { rows: [row] } = await query(`${postSelect} WHERE p.id=$2`, [req.user.id, postId]);
  if (!row) return res.status(404).json({ error: 'Post not found.' });
  const [enriched] = await enrichPostMedia(await attachComments([row], req.user.id));
  return res.json({ post: enriched });
}));

router.post('/', requireAuth, uploadImage.single('image'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Please select an image to upload.' });
  if (!verifyImageMagicBytes(req.file)) return res.status(400).json({ error: 'The uploaded file is not a valid image.' });
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : '';
  if (caption.length > 2200) return res.status(400).json({ error: 'Caption cannot exceed 2,200 characters.' });
  const objectKey = await uploadMedia(req.file, 'posts');
  try {
    const { rows: [created] } = await query(`INSERT INTO posts(user_id,image_url,caption) VALUES($1,$2,$3)
      RETURNING id,user_id AS "userId",image_url AS "imageUrl",caption,created_at AS "createdAt",updated_at AS "updatedAt"`, [req.user.id, objectKey, caption]);
    const { rows: [author] } = await query('SELECT full_name,username,avatar_url FROM users WHERE id=$1', [req.user.id]);
    const post = { ...created, authorFullName: author.full_name, authorUsername: author.username, authorAvatarUrl: await createMediaUrl(author.avatar_url), imageUrl: await createMediaUrl(objectKey), likesCount: 0, commentsCount: 0, isLiked: false, isOwner: true, comments: [] };
    broadcastToAll('post:new', { post: { ...post, isOwner: undefined } });
    return res.status(201).json({ message: 'Post published successfully.', post });
  } catch (error) { await deleteMedia(objectKey).catch(() => {}); throw error; }
}));

router.put('/:id', requireAuth, asyncRoute(async (req, res) => {
  const postId = Number(req.params.id);
  if (!idOk(postId)) return res.status(400).json({ error: 'Invalid post ID.' });
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : '';
  if (caption.length > 2200) return res.status(400).json({ error: 'Caption cannot exceed 2,200 characters.' });
  const { rows: [updated] } = await query(`UPDATE posts SET caption=$1,updated_at=now() WHERE id=$2 AND user_id=$3 RETURNING id`, [caption, postId, req.user.id]);
  if (!updated) {
    const { rows: [exists] } = await query('SELECT id FROM posts WHERE id=$1', [postId]);
    return exists ? res.status(403).json({ error: 'You can only edit captions on your own posts.' }) : res.status(404).json({ error: 'Post not found.' });
  }
  broadcastToAll('post:updated', { postId, caption });
  return res.json({ message: 'Caption updated successfully.', postId, caption });
}));

router.delete('/:id', requireAuth, asyncRoute(async (req, res) => {
  const postId = Number(req.params.id);
  if (!idOk(postId)) return res.status(400).json({ error: 'Invalid post ID.' });
  const { rows: [post] } = await query('DELETE FROM posts WHERE id=$1 AND user_id=$2 RETURNING id,image_url', [postId, req.user.id]);
  if (!post) {
    const { rows: [exists] } = await query('SELECT id FROM posts WHERE id=$1', [postId]);
    return exists ? res.status(403).json({ error: 'You can only delete your own posts.' }) : res.status(404).json({ error: 'Post not found.' });
  }
  await deleteMedia(mediaObjectKey(post.image_url)).catch((e) => console.error('Post image cleanup failed:', e));
  broadcastToAll('post:deleted', { postId });
  return res.json({ message: 'Post deleted successfully.', postId });
}));

router.post('/:id/like', requireAuth, asyncRoute(async (req, res) => {
  const postId = Number(req.params.id);
  if (!idOk(postId)) return res.status(400).json({ error: 'Invalid post ID.' });
  const { rows: [post] } = await query('SELECT id,user_id FROM posts WHERE id=$1', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found.' });
  const liked = await withTransaction(async (client) => {
    const { rows: [existing] } = await client.query('SELECT id FROM likes WHERE post_id=$1 AND user_id=$2', [postId, req.user.id]);
    if (existing) { await client.query('DELETE FROM likes WHERE id=$1', [existing.id]); return false; }
    await client.query('INSERT INTO likes(post_id,user_id) VALUES($1,$2) ON CONFLICT(post_id,user_id) DO NOTHING', [postId, req.user.id]);
    if (Number(post.user_id) !== Number(req.user.id)) {
      await client.query(`INSERT INTO notifications(user_id,actor_id,type,post_id,message) VALUES($1,$2,'like',$3,$4)
        ON CONFLICT DO NOTHING`, [post.user_id, req.user.id, postId, `${req.user.fullName} liked your post.`]);
    }
    return true;
  });
  if (liked && Number(post.user_id) !== Number(req.user.id)) {
    const { rows: [unread] } = await query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [post.user_id]);
    sendToUser(post.user_id, 'notification:new', { unreadCount: unread.count });
  }
  const { rows: [count] } = await query('SELECT COUNT(*)::int AS count FROM likes WHERE post_id=$1', [postId]);
  broadcastToAll('post:like', { postId, likesCount: count.count, actorId: req.user.id, liked });
  return res.json({ liked, likesCount: count.count, postId });
}));

router.post('/:id/comments', requireAuth, asyncRoute(async (req, res) => {
  const postId = Number(req.params.id);
  if (!idOk(postId)) return res.status(400).json({ error: 'Invalid post ID.' });
  const { rows: [post] } = await query('SELECT id,user_id FROM posts WHERE id=$1', [postId]);
  if (!post) return res.status(404).json({ error: 'Post not found.' });
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (!content) return res.status(400).json({ error: 'Comment text cannot be empty.' });
  if (content.length > 500) return res.status(400).json({ error: 'Comment cannot exceed 500 characters.' });
  let parent = null;
  if (req.body?.parentCommentId) {
    const parentId = Number(req.body.parentCommentId);
    if (!idOk(parentId)) return res.status(400).json({ error: 'Invalid parent comment ID.' });
    const { rows: [p] } = await query('SELECT id,user_id,post_id FROM comments WHERE id=$1', [parentId]);
    if (!p || Number(p.post_id) !== postId) return res.status(404).json({ error: 'Parent comment not found on this post.' });
    parent = p;
  }
  const mentions = await extractMentionedUsers(content);
  const targets = new Set();
  const snippet = content.slice(0, 60) + (content.length > 60 ? '...' : '');
  const comment = await withTransaction(async (client) => {
    const { rows: [created] } = await client.query(`INSERT INTO comments(post_id,user_id,parent_comment_id,content) VALUES($1,$2,$3,$4)
      RETURNING id,post_id AS "postId",user_id AS "userId",parent_comment_id AS "parentCommentId",content,created_at AS "createdAt"`, [postId, req.user.id, parent?.id || null, content]);
    for (const m of mentions) {
      await client.query(`INSERT INTO comment_mentions(comment_id,post_id,mentioned_user_id,mentioning_user_id) VALUES($1,$2,$3,$4) ON CONFLICT(comment_id,mentioned_user_id) DO NOTHING`, [created.id, postId, m.id, req.user.id]);
      if (Number(m.id) !== Number(req.user.id)) {
        await client.query(`INSERT INTO notifications(user_id,actor_id,type,post_id,comment_id,message) VALUES($1,$2,'mention',$3,$4,$5)`, [m.id, req.user.id, postId, created.id, `${req.user.fullName} mentioned you in a comment: "${snippet}"`]);
        targets.add(Number(m.id));
      }
    }
    if (parent && Number(parent.user_id) !== Number(req.user.id) && !targets.has(Number(parent.user_id))) {
      await client.query(`INSERT INTO notifications(user_id,actor_id,type,post_id,comment_id,message) VALUES($1,$2,'reply',$3,$4,$5)`, [parent.user_id, req.user.id, postId, created.id, `${req.user.fullName} replied to your comment: "${snippet}"`]);
      targets.add(Number(parent.user_id));
    }
    if (Number(post.user_id) !== Number(req.user.id) && !targets.has(Number(post.user_id))) {
      await client.query(`INSERT INTO notifications(user_id,actor_id,type,post_id,comment_id,message) VALUES($1,$2,'comment',$3,$4,$5)`, [post.user_id, req.user.id, postId, created.id, `${req.user.fullName} commented on your post: "${snippet}"`]);
      targets.add(Number(post.user_id));
    }
    return created;
  });
  for (const userId of targets) {
    const { rows: [unread] } = await query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND is_read=false', [userId]);
    sendToUser(userId, 'notification:new', { unreadCount: unread.count });
  }
  const { rows: [author] } = await query('SELECT username,full_name,avatar_url FROM users WHERE id=$1', [req.user.id]);
  const commentData = { ...comment, authorUsername: author.username, authorFullName: author.full_name, authorAvatarUrl: await createMediaUrl(author.avatar_url), isOwner: true, mentions: mentions.map((m) => ({ userId: m.id, username: m.username, fullName: m.fullName })) };
  const { rows: [count] } = await query('SELECT COUNT(*)::int AS count FROM comments WHERE post_id=$1', [postId]);
  broadcastToAll('comment:new', { postId, comment: commentData, commentsCount: count.count });
  return res.status(201).json({ comment: commentData, commentsCount: count.count });
}));

router.delete('/comments/:commentId', requireAuth, asyncRoute(async (req, res) => {
  const commentId = Number(req.params.commentId);
  if (!idOk(commentId)) return res.status(400).json({ error: 'Invalid comment ID.' });
  const { rows: [comment] } = await query('DELETE FROM comments WHERE id=$1 AND user_id=$2 RETURNING id,post_id AS "postId"', [commentId, req.user.id]);
  if (!comment) {
    const { rows: [exists] } = await query('SELECT id FROM comments WHERE id=$1', [commentId]);
    return exists ? res.status(403).json({ error: 'You can only delete your own comments.' }) : res.status(404).json({ error: 'Comment not found.' });
  }
  const { rows: [count] } = await query('SELECT COUNT(*)::int AS count FROM comments WHERE post_id=$1', [comment.postId]);
  broadcastToAll('comment:deleted', { commentId, postId: comment.postId, commentsCount: count.count });
  return res.json({ deleted: true, commentId, postId: comment.postId, commentsCount: count.count });
}));

export default router;
