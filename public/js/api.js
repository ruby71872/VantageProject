const DEFAULT_HEADERS = {
  'X-Requested-With': 'Vantage',
};

async function request(url, options = {}) {
  const { body, headers = {}, ...rest } = options;
  const isFormData = body instanceof FormData;

  const finalHeaders = {
    ...DEFAULT_HEADERS,
    ...headers,
  };

  if (!isFormData && body !== undefined) {
    finalHeaders['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...rest,
    headers: finalHeaders,
    body: isFormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
  });

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : {};

  if (!response.ok) {
    const err = new Error(data.error || `Request failed (${response.status})`);
    err.status = response.status;
    throw err;
  }

  return data;
}

export const api = {
  // Auth
  me: () => request('/api/auth/me'),
  register: (payload) => request('/api/auth/register', { method: 'POST', body: payload }),
  login: (payload) => request('/api/auth/login', { method: 'POST', body: payload }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),

  // Users & Profiles
  getSuggestedUsers: () => request('/api/users/suggested'),
  searchUsers: (q) => request(`/api/users/search?q=${encodeURIComponent(q || '')}`),
  mentionSuggest: (q) => request(`/api/users/mention-suggest?q=${encodeURIComponent(q || '')}`),
  getProfile: (username) => request(`/api/users/${encodeURIComponent(username)}`),
  updateProfile: (formData) => request('/api/users/profile', { method: 'PUT', body: formData }),
  updatePassword: (payload) => request('/api/users/password', { method: 'PUT', body: payload }),
  deleteAccount: (password) =>
    request('/api/users/account', { method: 'DELETE', body: { password } }),
  toggleFollow: (userId) => request(`/api/users/${userId}/follow`, { method: 'POST' }),
  getFollowers: (userId) => request(`/api/users/${userId}/followers`),
  getFollowing: (userId) => request(`/api/users/${userId}/following`),

  // Posts & Interactions
  getFeed: (filter = 'all') => request(`/api/posts/feed?filter=${encodeURIComponent(filter)}`),
  getExplore: () => request('/api/posts/explore'),
  getPost: (id) => request(`/api/posts/${id}`),
  createPost: (formData) => request('/api/posts', { method: 'POST', body: formData }),
  updatePost: (id, caption) =>
    request(`/api/posts/${id}`, { method: 'PUT', body: { caption } }),
  deletePost: (id) => request(`/api/posts/${id}`, { method: 'DELETE' }),
  toggleLike: (id) => request(`/api/posts/${id}/like`, { method: 'POST' }),
  getComments: (postId) => request(`/api/posts/${postId}/comments`),
  addComment: (postId, content, parentCommentId = null) =>
    request(`/api/posts/${postId}/comments`, {
      method: 'POST',
      body: parentCommentId ? { content, parentCommentId } : { content },
    }),
  deleteComment: (commentId) =>
    request(`/api/posts/comments/${commentId}`, { method: 'DELETE' }),

  // Notifications
  getNotifications: (filter = 'all') =>
    request(`/api/notifications?filter=${encodeURIComponent(filter)}`),
  getUnreadCount: () => request('/api/notifications/unread-count'),
  markAllNotificationsRead: (filter = 'all') =>
    request(`/api/notifications/read-all?filter=${encodeURIComponent(filter)}`, { method: 'PUT' }),
  markNotificationRead: (id) =>
    request(`/api/notifications/${id}/read`, { method: 'PUT' }),

  // Direct Messaging
  getConversations: () => request('/api/messages/conversations'),
  getUnreadMessagesCount: () => request('/api/messages/unread-count'),
  openConversation: (targetUserId) =>
    request('/api/messages/conversations', { method: 'POST', body: { targetUserId } }),
  getConversationMessages: (conversationId) =>
    request(`/api/messages/conversations/${conversationId}`),
  sendMessage: (conversationId, formData) =>
    request(`/api/messages/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: formData,
    }),
  markConversationSeen: (conversationId) =>
    request(`/api/messages/conversations/${conversationId}/seen`, { method: 'PUT' }),
  toggleStarMessage: (messageId) =>
    request(`/api/messages/${messageId}/star`, { method: 'POST' }),
  forwardMessage: (messageId, payload) =>
    request(`/api/messages/${messageId}/forward`, { method: 'POST', body: payload }),
  getStarredMessages: () => request('/api/messages/starred'),
  deleteMessage: (messageId) =>
    request(`/api/messages/${messageId}`, { method: 'DELETE' }),
};
