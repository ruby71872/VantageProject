import { api } from './api.js';
import {
  closeModal,
  escapeHtml,
  formatMessageTime,
  formatRelativeTime,
  icons,
  openModal,
  renderAvatar,
  renderCommentContent,
  sanitizeUrl,
  showToast,
} from './ui.js';

const state = {
  user: null,
  authChecked: false,
  authMode: 'login',
  activeView: 'feed',
  lastNonMessageView: 'feed',
  feedFilter: 'all',
  feedPosts: [],
  suggestedUsers: [],
  explorePosts: [],
  searchQuery: '',
  searchResults: [],
  notifications: [],
  notifFilter: 'all',
  notificationsLoaded: false,
  notificationsDirty: true,
  notificationsLoading: false,
  unreadCount: 0,
  unreadMentions: 0,
  unreadMessagesNotifs: 0,
  unreadMessages: 0,
  conversations: [],
  messagesLoaded: false,
  messagesDirty: true,
  messagesLoading: false,
  messagesByConv: {},
  activeConversationId: null,
  activeMessages: [],
  chatReplyTargetByConv: {},
  emojiPickerOpen: false,
  typingByConv: {},
  onlineUserIds: new Set(),
  chatSearchQuery: '',
  replyTargetByPost: {},
  profileData: null,
  profilePosts: [],
  profileUsername: null,
  theme: 'light',
};

let notifPollTimer = null;
let wsFallbackTimer = null;
let searchDebounceTimer = null;
let wsClient = null;
let wsReconnectTimer = null;
let wsReconnectDelay = 1500;
let chatTypingStopTimer = null;
let lastTypingEmitAt = 0;
let wsHasConnectedOnce = false;
let lastVisibilitySyncAt = 0;
const pendingLikeIds = new Set();

// ==================== Theme ====================
function initTheme() {
  const saved = localStorage.getItem('vantage_theme');
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved === 'dark' || saved === 'light' ? saved : prefersDark ? 'dark' : 'light';
  applyTheme(theme);
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.classList.toggle('dark', theme === 'dark');
  localStorage.setItem('vantage_theme', theme);
}

function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  renderApp();
}

// ==================== Validation Helpers ====================
function validateFullNameClient(name) {
  const cleaned = String(name || '').trim().replace(/\s+/g, ' ');
  if (cleaned.length < 2 || cleaned.length > 60) {
    return 'Full name must be between 2 and 60 characters.';
  }
  if (!/^[A-Za-z ]+$/.test(cleaned)) {
    return 'Full name must contain alphabets and spaces only (no numbers or special characters).';
  }
  return '';
}

function validateUsernameClient(username) {
  const cleaned = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9._]{3,30}$/.test(cleaned)) {
    return 'Username must be 3–30 characters using letters, numbers, periods, or underscores.';
  }
  if (cleaned.startsWith('.') || cleaned.endsWith('.') || cleaned.includes('..')) {
    return 'Username cannot start, end, or repeat consecutive periods.';
  }
  return '';
}

function validateEmailClient(email) {
  const cleaned = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleaned)) {
    return 'Please enter a valid email address.';
  }
  return '';
}

// ==================== Boot, WebSocket & Navigation ====================
async function bootstrap() {
  initTheme();
  renderLoadingScreen();
  try {
    const res = await api.me();
    state.user = res.user;
    state.unreadCount = res.user.unreadNotifications || 0;
    state.unreadMessages = res.user.unreadMessages || 0;
    state.authChecked = true;
    startNotifPolling();
    connectWebSocket();
    await navigateTo('feed');
  } catch {
    state.user = null;
    state.authChecked = true;
    renderApp();
  }
}

function sendWs(type, payload = {}) {
  if (wsClient && wsClient.readyState === WebSocket.OPEN) {
    wsClient.send(JSON.stringify({ type, payload }));
  }
}

function disconnectWebSocket() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (chatTypingStopTimer) {
    clearTimeout(chatTypingStopTimer);
    chatTypingStopTimer = null;
  }
  if (wsClient) {
    const existing = wsClient;
    wsClient = null;
    try {
      existing.close();
    } catch {
      // ignore close errors
    }
  }
}

function connectWebSocket() {
  if (!state.user) return;
  if (wsClient && (wsClient.readyState === WebSocket.OPEN || wsClient.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws`;

  let socket;
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    return;
  }
  wsClient = socket;

  socket.addEventListener('open', () => {
    wsReconnectDelay = 1500;
    if (wsHasConnectedOnce) {
      syncActiveViewOnReconnect();
    } else {
      wsHasConnectedOnce = true;
    }
  });

  socket.addEventListener('message', (event) => {
    let parsed;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (parsed && parsed.type) {
      handleWsEvent(parsed.type, parsed.payload || {});
    }
  });

  socket.addEventListener('close', () => {
    if (wsClient === socket) {
      wsClient = null;
    }
    if (state.user) {
      wsReconnectTimer = setTimeout(() => {
        wsReconnectDelay = Math.min(wsReconnectDelay * 1.5, 12000);
        connectWebSocket();
      }, wsReconnectDelay);
    }
  });
}

function renderFeedContentPreservingDrafts() {
  const container = document.getElementById('feed-posts-container');
  const drafts = new Map();
  let focusedPostId = null;

  if (container) {
    container.querySelectorAll('[data-comment-form]').forEach((form) => {
      const pid = Number(form.getAttribute('data-comment-form'));
      const input = form.querySelector('.comment-input');
      if (input && input.value) {
        drafts.set(pid, input.value);
      }
      if (input && document.activeElement === input) {
        focusedPostId = pid;
      }
    });
  }

  renderFeedContent();

  if (drafts.size > 0 && container) {
    drafts.forEach((val, pid) => {
      const form = container.querySelector(`[data-comment-form="${pid}"]`);
      const input = form?.querySelector('.comment-input');
      const btn = form?.querySelector('.comment-submit');
      if (input) {
        input.value = val;
        if (btn) btn.disabled = !val.trim();
        if (focusedPostId === pid) {
          input.focus();
          const len = input.value.length;
          input.setSelectionRange(len, len);
        }
      }
    });
  }
}

async function syncActiveViewOnReconnect() {
  if (!state.user) return;
  const now = Date.now();
  if (now - lastVisibilitySyncAt < 1500) return;
  lastVisibilitySyncAt = now;

  try {
    const [{ unreadCount }, { unreadMessagesCount }] = await Promise.all([
      api.getUnreadCount(),
      api.getUnreadMessagesCount(),
    ]);
    if (unreadCount > state.unreadCount) {
      state.notificationsDirty = true;
    }
    state.unreadCount = unreadCount;
    state.unreadMessages = unreadMessagesCount;
    updateUnreadBadgesDom();
  } catch {
    // ignore transient sync error
  }

  state.messagesDirty = true;

  try {
    if (state.activeView === 'feed') {
      const res = await api.getFeed(state.feedFilter);
      if (state.activeView === 'feed') {
        state.feedPosts = res.posts || [];
        renderFeedContentPreservingDrafts();
      }
    } else if (state.activeView === 'explore') {
      const res = await api.getExplore();
      if (state.activeView === 'explore') {
        state.explorePosts = res.posts || [];
        renderExploreView();
      }
    } else if (state.activeView === 'profile' && state.profileUsername) {
      const res = await api.getProfile(state.profileUsername);
      if (state.activeView === 'profile' && state.profileUsername === res.profile.username) {
        state.profileData = res.profile;
        state.profilePosts = res.posts || [];
        renderProfileView();
      }
    } else if (state.activeView === 'messages') {
      const res = await api.getConversations();
      state.conversations = res.conversations || [];
      state.messagesLoaded = true;
      state.messagesDirty = false;
      if (state.activeView === 'messages') {
        renderConversationListPane();
        if (state.activeConversationId) {
          await selectConversation(state.activeConversationId, { forceRefresh: true });
        }
      }
    } else if (state.activeView === 'notifications') {
      await loadNotificationsData({ silent: true });
    }
  } catch {
    // ignore transient view sync failure
  }

  const openSereneList = document.querySelector('[id^="all-comments-list-"]');
  if (openSereneList) {
    const postId = Number(openSereneList.id.replace('all-comments-list-', ''));
    if (postId) {
      api.getComments(postId).then((res) => {
        const freshComments = Array.isArray(res.comments) ? res.comments : [];
        syncPostInLists(postId, (p) => {
          p.comments = freshComments;
          p.commentsCount = res.commentsCount;
        });
        const liveList = document.getElementById(`all-comments-list-${postId}`);
        if (liveList) {
          renderSereneCommentsThread(liveList, freshComments, postId);
          const titleEl = document.querySelector('.modal-title');
          if (titleEl) {
            titleEl.textContent = `Comments (${freshComments.length})`;
          }
        }
      }).catch(() => {});
    }
  }

  const openDetailList = document.querySelector('[id^="modal-comments-list-"]');
  if (openDetailList) {
    const postId = Number(openDetailList.id.replace('modal-comments-list-', ''));
    if (postId) {
      api.getComments(postId).then((res) => {
        const freshComments = Array.isArray(res.comments) ? res.comments : [];
        syncPostInLists(postId, (p) => {
          p.comments = freshComments;
          p.commentsCount = res.commentsCount;
        });
        const liveDetailList = document.getElementById(`modal-comments-list-${postId}`);
        if (liveDetailList) {
          const existingEmpty = liveDetailList.querySelector('[data-empty-comments]');
          if (freshComments.length > 0 && existingEmpty) existingEmpty.remove();
          freshComments.forEach((c) => {
            if (!liveDetailList.querySelector(`[data-comment-id="${c.id}"]`)) {
              liveDetailList.insertAdjacentHTML('beforeend', renderModalCommentRow(c, postId));
            }
          });
          bindModalCommentEvents(liveDetailList, postId);
        }
      }).catch(() => {});
    }
  }
}

if (!window.__vantageVisibilitySyncBound) {
  window.__vantageVisibilitySyncBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.user) {
      connectWebSocket();
      syncActiveViewOnReconnect();
    }
  });
}

function handleWsEvent(type, payload) {
  if (type === 'ws:ready') {
    state.onlineUserIds = new Set(payload.onlineUserIds || []);
    if (state.activeView === 'messages') {
      renderConversationListPane();
      updateActiveChatHeaderPresence();
    } else if (state.activeView === 'profile' && state.profileData) {
      state.profileData.isOnline = state.onlineUserIds.has(state.profileData.id);
      updateProfilePresenceDom();
    }
    return;
  }

  if (type === 'presence:update') {
    const uid = Number(payload.userId);
    if (payload.isOnline) {
      state.onlineUserIds.add(uid);
    } else {
      state.onlineUserIds.delete(uid);
    }

    state.conversations.forEach((c) => {
      if (c.participant && c.participant.id === uid) {
        c.participant.isOnline = Boolean(payload.isOnline);
        if (payload.lastSeen) c.participant.lastSeen = payload.lastSeen;
      }
    });

    if (state.profileData && state.profileData.id === uid) {
      state.profileData.isOnline = Boolean(payload.isOnline);
      if (payload.lastSeen) state.profileData.lastSeen = payload.lastSeen;
      updateProfilePresenceDom();
    }

    if (state.activeView === 'messages') {
      renderConversationListPane();
      updateActiveChatHeaderPresence();
    }
    return;
  }

  if (type === 'typing:update') {
    const convId = Number(payload.conversationId);
    state.typingByConv[convId] = Boolean(payload.isTyping);
    if (state.activeView === 'messages') {
      renderConversationListPane();
      if (state.activeConversationId === convId) {
        updateChatTypingIndicator();
        updateActiveChatHeaderPresence();
      }
    }
    return;
  }

  if (type === 'message:new') {
    const msg = payload.message;
    if (!msg) return;
    const convId = Number(msg.conversationId);

    // Clear typing state on arrival
    if (!msg.isOwn) {
      state.typingByConv[convId] = false;
    }

    const isViewingThisChat =
      state.activeView === 'messages' && state.activeConversationId === convId;

    // Update cached thread if already loaded
    if (Array.isArray(state.messagesByConv[convId])) {
      if (!state.messagesByConv[convId].some((m) => m.id === msg.id)) {
        state.messagesByConv[convId].push(msg);
      }
    }

    // Update or insert conversation in sidebar list
    const existingIdx = state.conversations.findIndex((c) => c.id === convId);
    if (existingIdx !== -1) {
      const conv = state.conversations[existingIdx];
      conv.lastMessage = msg;
      conv.updatedAt = msg.createdAt;
      if (!msg.isOwn && !isViewingThisChat) {
        conv.unreadCount = (conv.unreadCount || 0) + 1;
      }
      state.conversations.splice(existingIdx, 1);
      state.conversations.unshift(conv);
    } else if (payload.conversation) {
      const nextConv = {
        ...payload.conversation,
        lastMessage: msg,
        updatedAt: msg.createdAt,
        unreadCount:
          !msg.isOwn && !isViewingThisChat
            ? Math.max(1, Number(payload.conversation.unreadCount || 1))
            : 0,
      };
      state.conversations.unshift(nextConv);
    } else if (state.messagesLoaded) {
      // Fetch conversation list silently so newly initiated chats appear immediately
      api.getConversations().then((res) => {
        state.conversations = res.conversations || [];
        if (state.activeView === 'messages') renderConversationListPane();
      }).catch(() => {});
    } else {
      state.messagesDirty = true;
    }

    if (isViewingThisChat) {
      if (!state.activeMessages.some((m) => m.id === msg.id)) {
        state.activeMessages.push(msg);
      }
      if (!document.querySelector(`[data-msg-id="${msg.id}"]`)) {
        appendOrUpdateMessageInChat(msg);
      }
      updateChatTypingIndicator();
      updateActiveChatHeaderPresence();
      if (!msg.isOwn) {
        sendWs('message:seen', { conversationId: convId });
      }
    }

    if (state.activeView === 'messages') {
      renderConversationListPane();
    }
    return;
  }

  if (type === 'message:status') {
    const convId = Number(payload.conversationId);
    const ids = new Set(payload.messageIds || []);
    const nextStatus = payload.status;

    state.conversations.forEach((c) => {
      if (c.id === convId && c.lastMessage && ids.has(c.lastMessage.id)) {
        c.lastMessage.status = nextStatus;
        if (nextStatus === 'seen') c.lastMessage.isRead = true;
      }
    });

    if (Array.isArray(state.messagesByConv[convId])) {
      state.messagesByConv[convId].forEach((m) => {
        if (ids.has(m.id)) {
          m.status = nextStatus;
          if (nextStatus === 'seen') {
            m.isRead = true;
            m.seenAt = payload.seenAt || m.seenAt;
          }
        }
      });
    }

    if (state.activeConversationId === convId) {
      state.activeMessages.forEach((m) => {
        if (ids.has(m.id)) {
          m.status = nextStatus;
          if (nextStatus === 'seen') {
            m.isRead = true;
            m.seenAt = payload.seenAt || m.seenAt;
          }
          const receiptEl = document.querySelector(`[data-receipt-msg="${m.id}"]`);
          if (receiptEl) {
            receiptEl.outerHTML = renderMessageReceiptHtml(m);
          }
        }
      });
    }
    return;
  }

  if (type === 'message:deleted') {
    const convId = Number(payload.conversationId);
    const messageId = Number(payload.messageId);

    const conv = state.conversations.find((c) => c.id === convId);
    if (conv) {
      conv.lastMessage = payload.lastMessage || null;
    }

    if (Array.isArray(state.messagesByConv[convId])) {
      state.messagesByConv[convId] = state.messagesByConv[convId].filter((m) => m.id !== messageId);
    }

    if (state.chatReplyTargetByConv[convId]?.id === messageId) {
      delete state.chatReplyTargetByConv[convId];
      if (state.activeConversationId === convId) {
        renderChatReplyBar(convId);
      }
    }

    if (state.activeConversationId === convId) {
      state.activeMessages = state.activeMessages.filter((m) => m.id !== messageId);
      document.querySelector(`[data-msg-id="${messageId}"]`)?.remove();
      if (!state.activeMessages.length) {
        const scroller = document.getElementById('chat-messages-scroll');
        if (scroller) {
          scroller.innerHTML = renderEmptyChatThreadHtml();
        }
      }
    }

    if (state.activeView === 'messages') {
      renderConversationListPane();
    }
    return;
  }

  if (type === 'dm:unread') {
    state.unreadMessages = Number(payload.unreadMessagesCount || 0);
    updateUnreadBadgesDom();
    return;
  }

  if (type === 'notifications:unread') {
    state.unreadCount = Number(payload.unreadCount || 0);
    state.notificationsDirty = true;
    updateUnreadBadgesDom();
    return;
  }

  if (type === 'post:new') {
    const raw = payload.post;
    if (!raw) return;
    const post = {
      ...raw,
      comments: Array.isArray(raw.comments) ? raw.comments : [],
      isLiked: Boolean(raw.isLiked),
      isOwner: Number(raw.userId) === Number(state.user?.id),
    };

    if (!state.explorePosts.some((p) => p.id === post.id)) {
      state.explorePosts.unshift(post);
      if (state.activeView === 'explore') {
        renderExploreView();
      }
    }

    if (state.activeView === 'profile' && state.profileData && state.profileData.id === post.userId) {
      if (!state.profilePosts.some((p) => p.id === post.id)) {
        state.profilePosts.unshift(post);
        state.profileData.postsCount = (state.profileData.postsCount || 0) + 1;
        renderProfileView();
      }
    }

    if (state.feedFilter === 'all' || post.isOwner) {
      if (!state.feedPosts.some((p) => p.id === post.id)) {
        state.feedPosts.unshift(post);
        if (state.activeView === 'feed') {
          const container = document.getElementById('feed-posts-container');
          if (container) {
            const existingEmpty = container.querySelector('.empty-state');
            if (existingEmpty) {
              renderFeedContent();
            } else if (!container.querySelector(`[data-post-id="${post.id}"]`)) {
              container.insertAdjacentHTML('afterbegin', renderPostCardHtml(post));
              const newCard = container.querySelector(`[data-post-id="${post.id}"]`);
              if (newCard) bindPostCardEvents(newCard);
            }
          }
        }
      }
    } else if (state.activeView === 'feed' && state.feedFilter === 'following') {
      api.getFeed('following').then((res) => {
        if (state.activeView === 'feed' && state.feedFilter === 'following') {
          state.feedPosts = res.posts || [];
          renderFeedContentPreservingDrafts();
        }
      }).catch(() => {});
    }
    return;
  }

  if (type === 'post:updated') {
    const postId = Number(payload.postId);
    const nextCaption = String(payload.caption ?? '');
    syncPostInLists(postId, (p) => {
      p.caption = nextCaption;
    });
    const post = findPostById(postId);
    const authorUsername = post?.authorUsername || '';
    document.querySelectorAll(`[data-caption-text="${postId}"]`).forEach((el) => {
      if (nextCaption) {
        el.style.display = 'block';
        el.innerHTML = `<span class="post-caption-author" data-open-profile="${escapeHtml(authorUsername)}">${escapeHtml(authorUsername)}</span><span>${escapeHtml(nextCaption)}</span>`;
        bindUserInteractionButtons(el);
      } else {
        el.style.display = 'none';
        el.innerHTML = '';
      }
    });
    const commentsModalList = document.getElementById(`all-comments-list-${postId}`);
    if (commentsModalList) {
      const captionEl = commentsModalList.closest('.comments-sheet')?.querySelector('.comments-post-caption');
      if (captionEl) {
        captionEl.textContent = nextCaption || 'Photo post';
        captionEl.style.color = nextCaption ? '' : 'var(--text-muted)';
      }
    }
    return;
  }

  if (type === 'post:deleted') {
    const postId = Number(payload.postId);
    const wasOnProfile = state.profilePosts.some((p) => p.id === postId);
    state.feedPosts = state.feedPosts.filter((p) => p.id !== postId);
    state.explorePosts = state.explorePosts.filter((p) => p.id !== postId);
    state.profilePosts = state.profilePosts.filter((p) => p.id !== postId);

    if (wasOnProfile && state.profileData) {
      state.profileData.postsCount = Math.max(0, (state.profileData.postsCount || 1) - 1);
    }

    if (state.activeView === 'feed') {
      const card = document.querySelector(`#feed-posts-container [data-post-id="${postId}"]`);
      if (card) card.remove();
      if (!state.feedPosts.length) renderFeedContent();
    } else if (state.activeView === 'explore') {
      renderExploreView();
    } else if (state.activeView === 'profile') {
      renderProfileView();
    }

    if (
      document.getElementById(`all-comments-list-${postId}`) ||
      document.getElementById(`modal-comments-list-${postId}`)
    ) {
      closeModal();
      showToast('This post was deleted.');
    }
    return;
  }

  if (type === 'post:like') {
    const postId = Number(payload.postId);
    const likesCount = Number(payload.likesCount || 0);
    const isOwnActor = Number(payload.actorId) === Number(state.user?.id);
    const liked = Boolean(payload.liked);

    syncPostInLists(postId, (post) => {
      post.likesCount = likesCount;
      if (isOwnActor) post.isLiked = liked;
    });

    document.querySelectorAll(`[data-likes-label="${postId}"]`).forEach((el) => {
      el.textContent = `${likesCount} ${likesCount === 1 ? 'like' : 'likes'}`;
    });

    if (isOwnActor) {
      document.querySelectorAll(`[data-like-post="${postId}"]`).forEach((btn) => {
        btn.classList.toggle('liked', liked);
        btn.setAttribute('aria-label', liked ? 'Unlike' : 'Like');
      });
    }

    if (state.activeView === 'explore' || state.activeView === 'profile') {
      document.querySelectorAll(`[data-open-post="${postId}"] .photo-tile-stat`).forEach((stat, idx) => {
        if (idx === 0) {
          const numEl = stat.querySelector('.tabular-nums');
          if (numEl) numEl.textContent = String(likesCount);
        }
      });
    }
    return;
  }

  if (type === 'comment:new') {
    const postId = Number(payload.postId);
    const rawComment = payload.comment;
    if (!rawComment) return;
    const comment = {
      ...rawComment,
      isOwner: Number(rawComment.userId) === Number(state.user?.id),
    };
    const nextCount = Number(payload.commentsCount || 0);

    syncPostInLists(postId, (post) => {
      if (!Array.isArray(post.comments)) post.comments = [];
      if (!post.comments.some((c) => Number(c.id) === Number(comment.id))) {
        post.comments.push(comment);
      }
      post.commentsCount = Math.max(nextCount, post.comments.length);
    });

    const post = findPostById(postId);
    const feedList = document.querySelector(`.post-card [data-comments-list="${postId}"]`);
    if (feedList && post) {
      const preview = (post.comments || []).slice(-2);
      feedList.innerHTML = preview.map((c) => renderCommentRowHtml(c, postId)).join('');
      bindPostCardEvents(feedList.closest('.post-card'));
    }
    updateFeedViewCommentsButton(postId);

    document.querySelectorAll(`[data-open-post="${postId}"] .photo-tile-stat`).forEach((stat, idx) => {
      if (idx === 1) {
        const numEl = stat.querySelector('.tabular-nums');
        if (numEl) numEl.textContent = String(post?.commentsCount ?? nextCount);
      }
    });

    const sereneList = document.getElementById(`all-comments-list-${postId}`);
    if (sereneList) {
      const allComments = post?.comments || [comment];
      renderSereneCommentsThread(sereneList, allComments, postId);
      const titleEl = document.querySelector('.modal-title');
      if (titleEl) {
        titleEl.textContent = `Comments (${allComments.length})`;
      }
    }

    const modalList = document.getElementById(`modal-comments-list-${postId}`);
    if (modalList && !modalList.querySelector(`[data-comment-id="${comment.id}"]`)) {
      const existingEmpty = modalList.querySelector('[data-empty-comments]');
      if (existingEmpty) existingEmpty.remove();
      modalList.insertAdjacentHTML('beforeend', renderModalCommentRow(comment, postId));
      bindModalCommentEvents(modalList, postId);
    }
    return;
  }

  if (type === 'comment:deleted') {
    const postId = Number(payload.postId);
    const commentId = Number(payload.commentId);
    const nextCount = Number(payload.commentsCount || 0);

    syncPostInLists(postId, (post) => {
      if (Array.isArray(post.comments)) {
        post.comments = post.comments.filter(
          (c) => Number(c.id) !== commentId && Number(c.parentCommentId) !== commentId
        );
      }
      post.commentsCount = nextCount;
    });

    document.querySelectorAll(`[data-comment-id="${commentId}"]`).forEach((el) => el.remove());

    const post = findPostById(postId);
    const feedList = document.querySelector(`.post-card [data-comments-list="${postId}"]`);
    if (feedList && post) {
      const preview = (post.comments || []).slice(-2);
      feedList.innerHTML = preview.map((c) => renderCommentRowHtml(c, postId)).join('');
      bindPostCardEvents(feedList.closest('.post-card'));
    }
    updateFeedViewCommentsButton(postId);

    document.querySelectorAll(`[data-open-post="${postId}"] .photo-tile-stat`).forEach((stat, idx) => {
      if (idx === 1) {
        const numEl = stat.querySelector('.tabular-nums');
        if (numEl) numEl.textContent = String(nextCount);
      }
    });

    const sereneList = document.getElementById(`all-comments-list-${postId}`);
    if (sereneList && post) {
      renderSereneCommentsThread(sereneList, post.comments || [], postId);
      const titleEl = document.querySelector('.modal-title');
      if (titleEl) {
        titleEl.textContent = `Comments (${(post.comments || []).length})`;
      }
    }

    const modalList = document.getElementById(`modal-comments-list-${postId}`);
    if (modalList && !modalList.querySelector('[data-comment-id]') && !modalList.querySelector('[data-empty-comments]')) {
      modalList.insertAdjacentHTML(
        'beforeend',
        `<p data-empty-comments style="font-size:13px;color:var(--text-muted);margin:8px 0;">No comments yet. Start the conversation.</p>`
      );
    }
    return;
  }

  if (type === 'notification:new') {
    state.unreadCount = Number(payload.unreadCount || 0);
    state.notificationsDirty = true;
    updateUnreadBadgesDom();
    if (state.activeView === 'notifications') {
      loadNotificationsData({ silent: true });
    }
  }
}

function startNotifPolling() {
  stopNotifPolling();
  notifPollTimer = setInterval(async () => {
    if (!state.user) return;
    try {
      const [{ unreadCount }, { unreadMessagesCount }] = await Promise.all([
        api.getUnreadCount(),
        api.getUnreadMessagesCount(),
      ]);
      let changed = false;
      if (unreadCount !== state.unreadCount) {
        if (unreadCount > state.unreadCount) {
          state.notificationsDirty = true;
        }
        state.unreadCount = unreadCount;
        changed = true;
      }
      if (unreadMessagesCount !== state.unreadMessages) {
        state.unreadMessages = unreadMessagesCount;
        changed = true;
      }
      if (changed) updateUnreadBadgesDom();
    } catch {
      // ignore transient poll error
    }
  }, 30000);

  wsFallbackTimer = setInterval(() => {
    if (!state.user || document.visibilityState !== 'visible') return;
    if (!wsClient || wsClient.readyState !== WebSocket.OPEN) {
      connectWebSocket();
      syncActiveViewOnReconnect();
    }
  }, 5000);
}

function stopNotifPolling() {
  if (notifPollTimer) {
    clearInterval(notifPollTimer);
    notifPollTimer = null;
  }
  if (wsFallbackTimer) {
    clearInterval(wsFallbackTimer);
    wsFallbackTimer = null;
  }
}

function updateUnreadBadgesDom() {
  document.querySelectorAll('[data-notif-badge]').forEach((el) => {
    if (state.unreadCount > 0) {
      el.textContent = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
      el.style.display = 'inline-flex';
    } else {
      el.style.display = 'none';
    }
  });
  document.querySelectorAll('[data-dm-badge]').forEach((el) => {
    if (state.unreadMessages > 0) {
      el.textContent = state.unreadMessages > 99 ? '99+' : String(state.unreadMessages);
      el.style.display = 'inline-flex';
    } else {
      el.style.display = 'none';
    }
  });
}

async function navigateTo(view, param = null) {
  if (!state.user) {
    renderApp();
    return;
  }

  // Avoid reloading the notifications window if it is already open and up-to-date
  if (view === 'notifications' && state.activeView === 'notifications') {
    if (state.notificationsDirty && !state.notificationsLoading) {
      await loadNotificationsData({ silent: true });
    }
    return;
  }

  // Avoid reloading the inbox window if it is already open (unless selecting a specific conversation)
  if (view === 'messages' && state.activeView === 'messages' && !param) {
    if (state.messagesDirty && !state.messagesLoading) {
      await loadMessagesData(null, { silent: true });
    }
    return;
  }

  if (state.activeView !== 'messages' && view === 'messages') {
    state.lastNonMessageView = state.activeView || 'feed';
  }
  if (view !== 'messages') {
    state.lastNonMessageView = view;
  }

  state.activeView = view;
  if (view === 'profile') {
    state.profileUsername = param || state.user.username;
  }
  if (view === 'messages') {
    if (param) {
      state.activeConversationId = Number(param);
    } else if (!state.activeConversationId && window.innerWidth >= 768 && state.conversations.length > 0) {
      state.activeConversationId = state.conversations[0].id;
    }
  } else {
    closeMessageContextMenu();
    state.activeConversationId = null;
  }
  renderApp();

  if (view === 'feed') {
    await loadFeedData();
  } else if (view === 'explore') {
    await loadExploreData();
  } else if (view === 'search') {
    await loadSearchData(state.searchQuery);
  } else if (view === 'messages') {
    if (!state.messagesLoaded || state.messagesDirty) {
      await loadMessagesData(param ? Number(param) : null, { silent: state.messagesLoaded });
    } else {
      await loadMessagesData(param ? Number(param) : null, { useCache: true });
    }
  } else if (view === 'notifications') {
    if (!state.notificationsLoaded || state.notificationsDirty) {
      await loadNotificationsData({ silent: state.notificationsLoaded });
    }
  } else if (view === 'profile') {
    await loadProfileData(state.profileUsername);
  }
}

async function loadFeedData() {
  const container = document.getElementById('feed-posts-container');
  if (container) {
    container.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Loading feed...</span></div>`;
  }
  try {
    const [feedRes, suggestedRes] = await Promise.all([
      api.getFeed(state.feedFilter),
      api.getSuggestedUsers(),
    ]);
    state.feedPosts = feedRes.posts || [];
    state.suggestedUsers = suggestedRes.users || [];
    renderFeedContent();
    renderSuggestedRail();
  } catch (err) {
    if (container) {
      container.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
    }
  }
}

async function loadExploreData() {
  const root = document.getElementById('view-root');
  if (!root) return;
  root.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Loading explore...</span></div>`;
  try {
    const [exploreRes, suggestedRes] = await Promise.all([
      api.getExplore(),
      api.getSuggestedUsers(),
    ]);
    state.explorePosts = exploreRes.posts || [];
    state.suggestedUsers = suggestedRes.users || [];
    renderExploreView();
  } catch (err) {
    root.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
  }
}

async function loadSearchData(query) {
  const resultsEl = document.getElementById('search-results-list');
  if (resultsEl) {
    resultsEl.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Searching creators...</span></div>`;
  }
  try {
    const res = await api.searchUsers(query);
    state.searchResults = res.users || [];
    renderSearchResults();
  } catch (err) {
    if (resultsEl) {
      resultsEl.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
    }
  }
}

async function loadNotificationsData(options = {}) {
  if (state.notificationsLoading) return;
  const root = document.getElementById('view-root');
  if (!root) return;
  state.notificationsLoading = true;
  if (!options.silent) {
    root.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Loading notifications...</span></div>`;
  }
  try {
    const res = await api.getNotifications(state.notifFilter);
    state.notifications = res.notifications || [];
    state.unreadCount = res.unreadCount || 0;
    state.unreadMentions = res.unreadMentions || 0;
    state.unreadMessagesNotifs = res.unreadMessagesNotifs || 0;
    state.notificationsLoaded = true;
    state.notificationsDirty = false;
    updateUnreadBadgesDom();
    if (state.activeView === 'notifications') {
      renderNotificationsView();
    }
  } catch (err) {
    if (!options.silent) {
      root.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
    }
  } finally {
    state.notificationsLoading = false;
  }
}

async function loadProfileData(username) {
  const root = document.getElementById('view-root');
  if (!root) return;
  root.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Loading profile...</span></div>`;
  try {
    const res = await api.getProfile(username);
    state.profileData = res.profile;
    state.profilePosts = res.posts || [];
    renderProfileView();
  } catch (err) {
    root.innerHTML = `
      <div class="narrow-container">
        <div class="empty-state">
          <h3>Profile unavailable</h3>
          <p>${escapeHtml(err.message)}</p>
          <button type="button" class="btn btn-primary" id="back-to-feed-btn">Return to Home</button>
        </div>
      </div>
    `;
    document.getElementById('back-to-feed-btn')?.addEventListener('click', () => navigateTo('feed'));
  }
}

// ==================== Root Render ====================
function renderLoadingScreen() {
  const app = document.getElementById('app');
  app.innerHTML = `
    <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;">
      <div class="loading-state"><span class="spinner"></span><span>Loading Vantage...</span></div>
    </div>
  `;
}

function renderApp() {
  const app = document.getElementById('app');
  if (!state.user) {
    app.innerHTML = renderAuthView();
    bindAuthEvents();
    return;
  }

  const badgeStyle = state.unreadCount > 0 ? 'inline-flex' : 'none';
  const badgeText = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
  const dmBadgeStyle = state.unreadMessages > 0 ? 'inline-flex' : 'none';
  const dmBadgeText = state.unreadMessages > 99 ? '99+' : String(state.unreadMessages);

  app.innerHTML = `
    <div class="app-shell ${state.activeView === 'messages' ? 'in-messages' : ''}">
      <!-- Mobile Top Bar -->
      <header class="mobile-topbar">
        <button type="button" class="auth-brand" data-nav="feed" aria-label="Vantage Home">
          ${icons.logo}
          <span>Vantage</span>
        </button>
        <div class="mobile-topbar-actions">
          <button type="button" class="icon-btn" id="mobile-theme-btn" aria-label="Toggle theme">
            ${state.theme === 'dark' ? icons.sun : icons.moon}
          </button>
          <button type="button" class="icon-btn" data-nav="messages" aria-label="Messages" style="position:relative;">
            ${icons.messages}
            <span class="mobile-badge" data-dm-badge style="display:${dmBadgeStyle}">${dmBadgeText}</span>
          </button>
          <button type="button" class="icon-btn" data-nav="notifications" aria-label="Notifications" style="position:relative;">
            ${icons.bell}
            <span class="mobile-badge" data-notif-badge style="display:${badgeStyle}">${badgeText}</span>
          </button>
          <button type="button" class="icon-btn" data-nav="settings" aria-label="Settings">
            ${icons.settings}
          </button>
        </div>
      </header>

      <!-- Desktop & Tablet Left Sidebar -->
      <aside class="sidebar" aria-label="Primary navigation">
        <div>
          <button type="button" class="sidebar-brand" data-nav="feed" style="width:100%;">
            ${icons.logo}
            <span class="sidebar-brand-text">Vantage</span>
          </button>

          <nav class="sidebar-nav">
            <button type="button" class="nav-item ${state.activeView === 'feed' ? 'active' : ''}" data-nav="feed" title="Home">
              ${icons.home}
              <span class="nav-label">Home</span>
            </button>
            <button type="button" class="nav-item ${state.activeView === 'search' ? 'active' : ''}" data-nav="search" title="Search">
              ${icons.search}
              <span class="nav-label">Search</span>
            </button>
            <button type="button" class="nav-item ${state.activeView === 'explore' ? 'active' : ''}" data-nav="explore" title="Explore">
              ${icons.explore}
              <span class="nav-label">Explore</span>
            </button>
            <button type="button" class="nav-item ${state.activeView === 'messages' ? 'active' : ''}" data-nav="messages" title="Messages">
              ${icons.messages}
              <span class="nav-label">Messages</span>
              <span class="notif-badge" data-dm-badge style="display:${dmBadgeStyle}">${dmBadgeText}</span>
            </button>
            <button type="button" class="nav-item" id="sidebar-create-btn" title="Create Post">
              ${icons.plusSquare}
              <span class="nav-label">Create Post</span>
            </button>
            <button type="button" class="nav-item ${state.activeView === 'notifications' ? 'active' : ''}" data-nav="notifications" title="Notifications">
              ${icons.bell}
              <span class="nav-label">Notifications</span>
              <span class="notif-badge" data-notif-badge style="display:${badgeStyle}">${badgeText}</span>
            </button>
            <button type="button" class="nav-item ${state.activeView === 'profile' && state.profileUsername === state.user.username ? 'active' : ''}" data-nav="profile" title="Profile">
              ${renderAvatar(state.user.avatarUrl, state.user.fullName, 'avatar-sm')}
              <span class="nav-label">Profile</span>
            </button>
            <button type="button" class="nav-item ${state.activeView === 'settings' ? 'active' : ''}" data-nav="settings" title="Settings">
              ${icons.settings}
              <span class="nav-label">Settings</span>
            </button>
          </nav>
        </div>

        <div class="sidebar-footer">
          <button type="button" class="nav-item" id="sidebar-theme-btn" title="Toggle theme">
            ${state.theme === 'dark' ? icons.sun : icons.moon}
            <span class="nav-label">${state.theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>
          </button>
          <button type="button" class="nav-item" id="sidebar-logout-btn" title="Logout">
            ${icons.logout}
            <span class="nav-label">Logout</span>
          </button>
        </div>
      </aside>

      <!-- Main Workspace -->
      <main class="main-content" id="view-root"></main>

      <!-- Mobile Bottom Navigation -->
      <nav class="mobile-bottom-nav" aria-label="Mobile navigation">
        <button type="button" class="mobile-nav-btn ${state.activeView === 'feed' ? 'active' : ''}" data-nav="feed">
          ${icons.home}
          <span>Home</span>
        </button>
        <button type="button" class="mobile-nav-btn ${state.activeView === 'search' ? 'active' : ''}" data-nav="search">
          ${icons.search}
          <span>Search</span>
        </button>
        <button type="button" class="mobile-nav-btn" id="mobile-create-btn">
          ${icons.plusSquare}
          <span>Create</span>
        </button>
        <button type="button" class="mobile-nav-btn ${state.activeView === 'explore' ? 'active' : ''}" data-nav="explore">
          ${icons.explore}
          <span>Explore</span>
        </button>
        <button type="button" class="mobile-nav-btn ${state.activeView === 'profile' && state.profileUsername === state.user.username ? 'active' : ''}" data-nav="profile">
          ${icons.user}
          <span>Profile</span>
        </button>
      </nav>
    </div>
  `;

  bindShellEvents();
  renderCurrentViewShell();
}

function bindShellEvents() {
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-nav');
      if (target === 'profile') {
        navigateTo('profile', state.user.username);
      } else {
        navigateTo(target);
      }
    });
  });

  document.getElementById('sidebar-create-btn')?.addEventListener('click', openCreatePostModal);
  document.getElementById('mobile-create-btn')?.addEventListener('click', openCreatePostModal);
  document.getElementById('sidebar-theme-btn')?.addEventListener('click', toggleTheme);
  document.getElementById('mobile-theme-btn')?.addEventListener('click', toggleTheme);
  document.getElementById('sidebar-logout-btn')?.addEventListener('click', handleLogout);
}

function renderCurrentViewShell() {
  const root = document.getElementById('view-root');
  if (!root) return;

  if (state.activeView === 'feed') {
    root.innerHTML = `
      <div class="feed-layout">
        <section class="feed-column">
          <div class="feed-header">
            <h1 class="page-title">Home Feed</h1>
            <div class="feed-filter-group" role="tablist" aria-label="Feed filter">
              <button type="button" class="feed-filter-btn ${state.feedFilter === 'all' ? 'active' : ''}" data-feed-filter="all">All Posts</button>
              <button type="button" class="feed-filter-btn ${state.feedFilter === 'following' ? 'active' : ''}" data-feed-filter="following">Following</button>
            </div>
          </div>
          <div id="feed-posts-container"></div>
        </section>
        <aside class="feed-rail" id="feed-rail"></aside>
      </div>
    `;
    document.querySelectorAll('[data-feed-filter]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextFilter = btn.getAttribute('data-feed-filter');
        if (nextFilter !== state.feedFilter) {
          state.feedFilter = nextFilter;
          document.querySelectorAll('[data-feed-filter]').forEach((b) =>
            b.classList.toggle('active', b.getAttribute('data-feed-filter') === state.feedFilter)
          );
          await loadFeedData();
        }
      });
    });
    renderFeedContent();
    renderSuggestedRail();
  } else if (state.activeView === 'search') {
    root.innerHTML = `
      <div class="narrow-container">
        <div class="feed-header">
          <h1 class="page-title">Search Creators</h1>
        </div>
        <div class="search-box">
          <span class="search-box-icon">${icons.search}</span>
          <input
            type="search"
            id="search-users-input"
            class="search-input"
            placeholder="Search by username or full name..."
            value="${escapeHtml(state.searchQuery)}"
            aria-label="Search users"
          />
        </div>
        <div class="panel-card" id="search-results-list"></div>
      </div>
    `;
    const input = document.getElementById('search-users-input');
    input?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        loadSearchData(state.searchQuery);
      }, 220);
    });
    renderSearchResults();
  } else if (state.activeView === 'explore') {
    renderExploreView();
  } else if (state.activeView === 'messages') {
    renderMessagesView();
  } else if (state.activeView === 'notifications') {
    renderNotificationsView();
  } else if (state.activeView === 'profile') {
    renderProfileView();
  } else if (state.activeView === 'settings') {
    renderSettingsView();
  }
}

// ==================== Auth View ====================
function renderAuthView() {
  const isLogin = state.authMode === 'login';
  return `
    <div class="auth-page">
      <div class="auth-showcase">
        <div class="auth-brand">
          ${icons.logo}
          <span>Vantage</span>
        </div>
        <div class="auth-showcase-copy">
          <h1>Share visual stories and follow creators you care about.</h1>
          <p>
            Publish photography directly from your device, exchange thoughtful comments, and build an authentic creative community.
          </p>
          <div class="auth-collage">
            <div class="auth-collage-item">
              <img src="/uploads/seed/post_architecture_minimal.jpg" alt="Architectural photography" onerror="this.style.display='none'" />
            </div>
            <div class="auth-collage-item">
              <img src="/uploads/seed/post_coffee_studio.jpg" alt="Studio lifestyle photography" onerror="this.style.display='none'" />
            </div>
            <div class="auth-collage-item">
              <img src="/uploads/seed/post_coastal_film.jpg" alt="Coastal landscape on film" onerror="this.style.display='none'" />
            </div>
            <div class="auth-collage-item">
              <img src="/uploads/seed/post_urban_night.jpg" alt="Evening street photography" onerror="this.style.display='none'" />
            </div>
          </div>
        </div>
        <div style="font-size:13px;color:var(--text-muted);">
          Vantage · Visual Social Platform
        </div>
      </div>

      <div class="auth-form-panel">
        <div class="auth-card">
          <div class="auth-card-header">
            <div class="auth-card-logo">
              ${icons.logo}
              <span>Vantage</span>
            </div>
            <button type="button" class="icon-btn" id="auth-theme-btn" aria-label="Toggle theme">
              ${state.theme === 'dark' ? icons.sun : icons.moon}
            </button>
          </div>

          <div class="segmented-tabs" role="tablist">
            <button type="button" class="segmented-tab ${isLogin ? 'active' : ''}" id="tab-login">Sign In</button>
            <button type="button" class="segmented-tab ${!isLogin ? 'active' : ''}" id="tab-register">Create Account</button>
          </div>

          <div id="auth-alert"></div>

          ${
            isLogin
              ? `
            <form id="login-form" novalidate>
              <div class="form-group">
                <label class="form-label" for="login-identifier">Username or Email</label>
                <input class="form-input" id="login-identifier" name="identifier" type="text" autocomplete="username" placeholder="e.g. mayalin or you@example.com" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="login-password">Password</label>
                <input class="form-input" id="login-password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required />
              </div>
              <button type="submit" class="btn btn-primary" id="login-submit-btn" style="width:100%;">Sign In</button>
            </form>
          `
              : `
            <form id="register-form" novalidate>
              <div class="form-group">
                <label class="form-label" for="reg-fullname">Full Name</label>
                <input class="form-input" id="reg-fullname" name="fullName" type="text" autocomplete="name" placeholder="e.g. Priya Sharma" required />
                <div class="form-hint">Alphabets and spaces only.</div>
                <div class="form-error" id="err-fullname"></div>
              </div>
              <div class="form-group">
                <label class="form-label" for="reg-username">Username</label>
                <input class="form-input" id="reg-username" name="username" type="text" autocomplete="username" placeholder="e.g. priyasharma" required />
                <div class="form-error" id="err-username"></div>
              </div>
              <div class="form-group">
                <label class="form-label" for="reg-email">Email Address</label>
                <input class="form-input" id="reg-email" name="email" type="email" autocomplete="email" placeholder="you@example.com" required />
                <div class="form-error" id="err-email"></div>
              </div>
              <div class="form-group">
                <label class="form-label" for="reg-password">Password</label>
                <input class="form-input" id="reg-password" name="password" type="password" autocomplete="new-password" placeholder="At least 6 characters" required />
                <div class="form-error" id="err-password"></div>
              </div>
              <button type="submit" class="btn btn-primary" id="register-submit-btn" style="width:100%;">Create Account</button>
            </form>
          `
          }
        </div>
      </div>
    </div>
  `;
}

function bindAuthEvents() {
  document.getElementById('auth-theme-btn')?.addEventListener('click', toggleTheme);
  document.getElementById('tab-login')?.addEventListener('click', () => {
    state.authMode = 'login';
    renderApp();
  });
  document.getElementById('tab-register')?.addEventListener('click', () => {
    state.authMode = 'register';
    renderApp();
  });

  const loginForm = document.getElementById('login-form');
  loginForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const alertEl = document.getElementById('auth-alert');
    const identifier = document.getElementById('login-identifier').value.trim();
    const password = document.getElementById('login-password').value;

    if (!identifier || !password) {
      alertEl.innerHTML = `<div class="alert-banner error">Please enter your username/email and password.</div>`;
      return;
    }

    const btn = document.getElementById('login-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    alertEl.innerHTML = '';

    try {
      const res = await api.login({ identifier, password });
      state.user = res.user;
      state.unreadCount = res.user.unreadNotifications || 0;
      state.unreadMessages = res.user.unreadMessages || 0;
      startNotifPolling();
      connectWebSocket();
      showToast(`Welcome back, ${res.user.fullName}`, 'success');
      await navigateTo('feed');
    } catch (err) {
      alertEl.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
      btn.disabled = false;
      btn.textContent = 'Sign In';
    }
  });

  const regForm = document.getElementById('register-form');
  if (regForm) {
    const fullNameInput = document.getElementById('reg-fullname');
    const usernameInput = document.getElementById('reg-username');
    const emailInput = document.getElementById('reg-email');
    const passwordInput = document.getElementById('reg-password');

    fullNameInput?.addEventListener('input', () => {
      const val = fullNameInput.value;
      document.getElementById('err-fullname').textContent = val ? validateFullNameClient(val) : '';
    });

    regForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const alertEl = document.getElementById('auth-alert');
      alertEl.innerHTML = '';

      const fullName = fullNameInput.value;
      const username = usernameInput.value;
      const email = emailInput.value;
      const password = passwordInput.value;

      const errName = validateFullNameClient(fullName);
      const errUser = validateUsernameClient(username);
      const errEmail = validateEmailClient(email);
      const errPass = password.length < 6 ? 'Password must be at least 6 characters.' : '';

      document.getElementById('err-fullname').textContent = errName;
      document.getElementById('err-username').textContent = errUser;
      document.getElementById('err-email').textContent = errEmail;
      document.getElementById('err-password').textContent = errPass;

      if (errName || errUser || errEmail || errPass) {
        return;
      }

      const btn = document.getElementById('register-submit-btn');
      btn.disabled = true;
      btn.textContent = 'Creating account...';

      try {
        const res = await api.register({ fullName, username, email, password });
        state.user = res.user;
        state.unreadCount = res.user.unreadNotifications || 0;
        state.unreadMessages = res.user.unreadMessages || 0;
        startNotifPolling();
        connectWebSocket();
        showToast('Account created! Welcome to Vantage.', 'success');
        await navigateTo('feed');
      } catch (err) {
        alertEl.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
        btn.disabled = false;
        btn.textContent = 'Create Account';
      }
    });
  }
}

async function handleLogout() {
  try {
    await api.logout();
  } catch {
    // proceed to clear local state
  }
  stopNotifPolling();
  wsHasConnectedOnce = false;
  disconnectWebSocket();
  state.user = null;
  state.feedPosts = [];
  state.notifications = [];
  state.notifFilter = 'all';
  state.notificationsLoaded = false;
  state.notificationsDirty = true;
  state.notificationsLoading = false;
  state.conversations = [];
  state.messagesLoaded = false;
  state.messagesDirty = true;
  state.messagesLoading = false;
  state.messagesByConv = {};
  state.activeConversationId = null;
  state.activeMessages = [];
  state.chatReplyTargetByConv = {};
  state.emojiPickerOpen = false;
  state.lastNonMessageView = 'feed';
  state.replyTargetByPost = {};
  state.typingByConv = {};
  state.onlineUserIds = new Set();
  state.unreadCount = 0;
  state.unreadMessages = 0;
  state.authMode = 'login';
  renderApp();
  showToast('Signed out.');
}

// ==================== Home Feed & Post Card ====================
function renderSuggestedRail() {
  const rail = document.getElementById('feed-rail');
  if (!rail || !state.user) return;

  const suggestionsHtml = state.suggestedUsers.length
    ? state.suggestedUsers
        .map(
          (u) => `
      <div class="user-row" data-suggested-id="${u.id}">
        <button type="button" class="user-row-info" data-open-profile="${escapeHtml(u.username)}">
          ${renderAvatar(u.avatarUrl, u.fullName, 'avatar-sm')}
          <div class="user-row-text">
            <span class="user-row-name">${escapeHtml(u.username)}</span>
            <span class="user-row-sub">${escapeHtml(u.fullName)}</span>
          </div>
        </button>
        <button type="button" class="btn btn-sm ${u.isFollowing ? 'btn-secondary' : 'btn-primary'}" data-follow-btn="${u.id}">
          ${u.isFollowing ? 'Following' : 'Follow'}
        </button>
      </div>
    `
        )
        .join('')
    : `<p style="font-size:13px;color:var(--text-muted);margin:0;">You are following everyone in this circle.</p>`;

  rail.innerHTML = `
    <div class="rail-card">
      <div class="user-row" style="padding:0;">
        <button type="button" class="user-row-info" data-open-profile="${escapeHtml(state.user.username)}">
          ${renderAvatar(state.user.avatarUrl, state.user.fullName, 'avatar-md')}
          <div class="user-row-text">
            <span class="user-row-name">${escapeHtml(state.user.username)}</span>
            <span class="user-row-sub">${escapeHtml(state.user.fullName)}</span>
          </div>
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="rail-create-btn">New Post</button>
      </div>
    </div>
    <div class="rail-card">
      <h2 class="rail-section-title">Suggested for you</h2>
      ${suggestionsHtml}
    </div>
  `;

  rail.querySelector('#rail-create-btn')?.addEventListener('click', openCreatePostModal);
  bindUserInteractionButtons(rail);
}

function renderFeedContent() {
  const container = document.getElementById('feed-posts-container');
  if (!container) return;

  if (!state.feedPosts.length) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${icons.image}</div>
        <h3>${state.feedFilter === 'following' ? 'No posts from followed creators yet' : 'No posts yet'}</h3>
        <p>${
          state.feedFilter === 'following'
            ? 'Follow creators from Explore or Suggested Creators to see their posts here.'
            : 'Share the first photograph with the Vantage community.'
        }</p>
        <button type="button" class="btn btn-primary" id="empty-create-btn">Create Post</button>
      </div>
    `;
    document.getElementById('empty-create-btn')?.addEventListener('click', openCreatePostModal);
    return;
  }

  container.innerHTML = state.feedPosts.map((post) => renderPostCardHtml(post)).join('');
  bindPostCardEvents(container);
}

function renderPostCardHtml(post) {
  const safeImg = sanitizeUrl(post.imageUrl);
  const comments = post.comments || [];
  const previewComments = comments.slice(-2);

  return `
    <article class="post-card" data-post-id="${post.id}">
      <div class="post-header">
        <button type="button" class="post-author-btn" data-open-profile="${escapeHtml(post.authorUsername)}">
          ${renderAvatar(post.authorAvatarUrl, post.authorFullName, 'avatar-sm')}
          <div class="post-author-meta">
            <span class="post-author-name">${escapeHtml(post.authorUsername)}</span>
            <span class="post-author-sub">
              <span>${escapeHtml(post.authorFullName)}</span>
              <span aria-hidden="true">·</span>
              <span>${escapeHtml(formatRelativeTime(post.createdAt))}</span>
            </span>
          </div>
        </button>
        ${
          post.isOwner
            ? `
          <div class="post-owner-actions">
            <button type="button" class="icon-btn" data-edit-post="${post.id}" title="Edit caption" aria-label="Edit caption">
              ${icons.edit}
            </button>
            <button type="button" class="icon-btn" data-delete-post="${post.id}" title="Delete post" aria-label="Delete post" style="color:var(--accent-danger);">
              ${icons.trash}
            </button>
          </div>
        `
            : ''
        }
      </div>

      <div class="post-media" data-open-post="${post.id}" style="cursor:pointer;">
        ${
          safeImg
            ? `<img src="${escapeHtml(safeImg)}" alt="${escapeHtml(post.caption || `Post by ${post.authorUsername}`)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.outerHTML='<div class=\\'media-fallback\\'><span>Image unavailable</span></div>'" />`
            : `<div class="media-fallback"><span>Image unavailable</span></div>`
        }
      </div>

      <div class="post-body">
        <div class="post-actions">
          <div class="post-actions-left">
            <button type="button" class="icon-btn like-btn ${post.isLiked ? 'liked' : ''}" data-like-post="${post.id}" aria-label="${post.isLiked ? 'Unlike' : 'Like'}">
              ${icons.heart}
            </button>
            <button type="button" class="icon-btn" data-focus-comment="${post.id}" aria-label="Comment on post">
              ${icons.comment}
            </button>
          </div>
        </div>

        <div class="post-likes-count tabular-nums" data-likes-label="${post.id}">
          ${post.likesCount} ${post.likesCount === 1 ? 'like' : 'likes'}
        </div>

        ${
          post.caption
            ? `
          <div class="post-caption" data-caption-text="${post.id}">
            <span class="post-caption-author" data-open-profile="${escapeHtml(post.authorUsername)}">${escapeHtml(post.authorUsername)}</span>
            <span>${escapeHtml(post.caption)}</span>
          </div>
        `
            : `<div class="post-caption" data-caption-text="${post.id}" style="display:none;"></div>`
        }

        ${
          comments.length > 0
            ? `<button type="button" class="view-comments-btn" data-open-comments="${post.id}">${
                comments.length > 2
                  ? `View all <span class="tabular-nums">${comments.length}</span> comments`
                  : `View comments (<span class="tabular-nums">${comments.length}</span>)`
              }</button>`
            : `<button type="button" class="view-comments-btn" data-open-comments="${post.id}" style="display:none;"></button>`
        }

        <div class="post-comments-preview" data-comments-list="${post.id}">
          ${previewComments.map((c) => renderCommentRowHtml(c, post.id)).join('')}
        </div>

        <div class="comment-composer-wrap" data-composer-wrap="${post.id}">
          ${renderReplyIndicatorHtml(post.id)}
          <form class="comment-form" data-comment-form="${post.id}">
            <input
              type="text"
              class="comment-input"
              placeholder="Add a comment... Use @ to mention"
              maxlength="500"
              aria-label="Add a comment"
              autocomplete="off"
            />
            <button type="submit" class="comment-submit" disabled>Post</button>
          </form>
        </div>
      </div>
    </article>
  `;
}

function renderReplyIndicatorHtml(postId) {
  const target = state.replyTargetByPost[postId];
  if (!target) return '';
  return `
    <div class="reply-indicator-bar" data-reply-bar="${postId}">
      <span>Replying to <strong>@${escapeHtml(target.username)}</strong></span>
      <button type="button" class="comment-delete-btn" data-cancel-reply="${postId}">Cancel</button>
    </div>
  `;
}

function renderCommentRowHtml(comment, postId) {
  return `
    <div class="comment-row" data-comment-id="${comment.id}">
      <div class="comment-text">
        <span class="comment-author" data-open-profile="${escapeHtml(comment.authorUsername)}">${escapeHtml(comment.authorUsername)}</span>
        <span>${renderCommentContent(comment.content, comment.mentions)}</span>
      </div>
      <div class="comment-actions-inline">
        <button type="button" class="comment-reply-btn" data-reply-comment="${comment.id}" data-reply-username="${escapeHtml(comment.authorUsername)}" data-reply-post="${postId}">Reply</button>
        ${
          comment.isOwner
            ? `<button type="button" class="comment-delete-btn" data-delete-comment="${comment.id}" title="Delete comment" aria-label="Delete comment">Delete</button>`
            : ''
        }
      </div>
    </div>
  `;
}

function attachMentionAutocomplete(inputEl, wrapEl) {
  if (!inputEl || !wrapEl || inputEl.dataset.mentionBound === '1') return;
  inputEl.dataset.mentionBound = '1';

  let dropdownEl = null;
  let suggestions = [];
  let activeIndex = 0;
  let debounceTimer = null;
  let currentTokenRange = null;

  function closeDropdown() {
    if (dropdownEl) {
      dropdownEl.remove();
      dropdownEl = null;
    }
    suggestions = [];
    activeIndex = 0;
    currentTokenRange = null;
  }

  function insertMention(username) {
    if (!currentTokenRange) return;
    const val = inputEl.value;
    const before = val.slice(0, currentTokenRange.start);
    const after = val.slice(currentTokenRange.end);
    const insertion = `@${username} `;
    inputEl.value = before + insertion + after;
    const nextPos = before.length + insertion.length;
    inputEl.focus();
    inputEl.setSelectionRange(nextPos, nextPos);
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    closeDropdown();
  }

  function renderDropdown() {
    if (!suggestions.length) {
      closeDropdown();
      return;
    }
    if (!dropdownEl) {
      dropdownEl = document.createElement('div');
      dropdownEl.className = 'mention-autocomplete';
      wrapEl.appendChild(dropdownEl);
    }
    dropdownEl.innerHTML = suggestions
      .map(
        (u, idx) => `
      <button type="button" class="mention-option ${idx === activeIndex ? 'active' : ''}" data-mention-idx="${idx}">
        ${renderAvatar(u.avatarUrl, u.fullName, 'avatar-sm')}
        <span class="mention-option-meta">
          <span class="mention-option-username">@${escapeHtml(u.username)}</span>
          <span class="mention-option-name">${escapeHtml(u.fullName)}</span>
        </span>
      </button>
    `
      )
      .join('');

    dropdownEl.querySelectorAll('.mention-option').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const idx = Number(btn.getAttribute('data-mention-idx'));
        if (suggestions[idx]) {
          insertMention(suggestions[idx].username);
        }
      });
    });
  }

  function checkCursorForMention() {
    const cursorPos = inputEl.selectionStart ?? inputEl.value.length;
    const textBefore = inputEl.value.slice(0, cursorPos);
    const match = textBefore.match(/(?:^|\s)@([a-zA-Z0-9._]*)$/);
    if (!match) {
      closeDropdown();
      return;
    }
    const query = match[1];
    const tokenStart = cursorPos - query.length - 1;
    currentTokenRange = { start: tokenStart, end: cursorPos };

    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      try {
        const res = await api.mentionSuggest(query);
        if (!document.body.contains(inputEl)) return;
        suggestions = res.users || [];
        activeIndex = 0;
        renderDropdown();
      } catch {
        closeDropdown();
      }
    }, 120);
  }

  inputEl.addEventListener('input', checkCursorForMention);
  inputEl.addEventListener('click', checkCursorForMention);
  inputEl.addEventListener('blur', () => {
    setTimeout(closeDropdown, 150);
  });
  inputEl.addEventListener('keydown', (e) => {
    if (!dropdownEl || !suggestions.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % suggestions.length;
      renderDropdown();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + suggestions.length) % suggestions.length;
      renderDropdown();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      if (suggestions[activeIndex]) {
        insertMention(suggestions[activeIndex].username);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeDropdown();
    }
  });
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clearReplyTargetForPost(postId) {
  if (!state.replyTargetByPost[postId]) return;
  delete state.replyTargetByPost[postId];
  document.querySelectorAll(`[data-reply-bar="${postId}"]`).forEach((el) => el.remove());
}

function syncReplyTargetWithInput(postId, inputEl) {
  const target = state.replyTargetByPost[postId];
  if (!target || !inputEl) return;
  const pattern = new RegExp(`(?:^|\\s)@${escapeRegExp(target.username)}(?:\\s|$|[.,!?:;])`, 'i');
  if (!pattern.test(inputEl.value)) {
    clearReplyTargetForPost(postId);
  }
}

function activateReplyToComment(postId, commentId, username, scopeRoot) {
  state.replyTargetByPost[postId] = { parentCommentId: commentId, username };
  const wrap =
    scopeRoot?.querySelector(`[data-composer-wrap="${postId}"]`) ||
    document.querySelector(`[data-composer-wrap="${postId}"]`);
  if (!wrap) return;

  wrap.querySelector(`[data-reply-bar="${postId}"]`)?.remove();
  const form = wrap.querySelector('form');
  if (form) {
    form.insertAdjacentHTML('beforebegin', renderReplyIndicatorHtml(postId));
    wrap.querySelector(`[data-cancel-reply="${postId}"]`)?.addEventListener('click', () => {
      clearReplyTargetForPost(postId);
    });
  }

  const input = wrap.querySelector('.comment-input');
  if (input) {
    const prefix = `@${username} `;
    if (!input.value.toLowerCase().startsWith(prefix.toLowerCase())) {
      input.value = prefix + input.value.trimStart();
    }
    input.focus();
    const pos = input.value.length;
    input.setSelectionRange(pos, pos);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function bindPostCardEvents(rootEl) {
  bindUserInteractionButtons(rootEl);

  rootEl.querySelectorAll('[data-open-post]').forEach((el) => {
    if (el.dataset.openPostBound === '1') return;
    el.dataset.openPostBound = '1';
    el.addEventListener('click', () => {
      const postId = Number(el.getAttribute('data-open-post'));
      openPostDetailModal(postId);
    });
  });

  rootEl.querySelectorAll('[data-open-comments], [data-focus-comment]').forEach((btn) => {
    if (btn.dataset.openCommentsBound === '1') return;
    btn.dataset.openCommentsBound = '1';
    btn.addEventListener('click', () => {
      const postId = Number(
        btn.getAttribute('data-open-comments') || btn.getAttribute('data-focus-comment')
      );
      if (postId) openAllCommentsModal(postId);
    });
  });

  rootEl.querySelectorAll('[data-like-post]').forEach((btn) => {
    if (btn.dataset.likeBound === '1') return;
    btn.dataset.likeBound = '1';
    btn.addEventListener('click', () => handleToggleLike(Number(btn.getAttribute('data-like-post'))));
  });

  rootEl.querySelectorAll('[data-edit-post]').forEach((btn) => {
    if (btn.dataset.editBound === '1') return;
    btn.dataset.editBound = '1';
    btn.addEventListener('click', () => {
      const postId = Number(btn.getAttribute('data-edit-post'));
      const post = findPostById(postId);
      if (post) openEditCaptionModal(post);
    });
  });

  rootEl.querySelectorAll('[data-delete-post]').forEach((btn) => {
    if (btn.dataset.delPostBound === '1') return;
    btn.dataset.delPostBound = '1';
    btn.addEventListener('click', () => {
      const postId = Number(btn.getAttribute('data-delete-post'));
      openDeletePostConfirmModal(postId);
    });
  });

  rootEl.querySelectorAll('[data-delete-comment]').forEach((btn) => {
    if (btn.dataset.delCommentBound === '1') return;
    btn.dataset.delCommentBound = '1';
    btn.addEventListener('click', () => {
      const commentId = Number(btn.getAttribute('data-delete-comment'));
      handleDeleteComment(commentId);
    });
  });

  rootEl.querySelectorAll('[data-reply-comment]').forEach((btn) => {
    if (btn.dataset.replyCommentBound === '1') return;
    btn.dataset.replyCommentBound = '1';
    btn.addEventListener('click', () => {
      const commentId = Number(btn.getAttribute('data-reply-comment'));
      const username = btn.getAttribute('data-reply-username');
      const postId = Number(btn.getAttribute('data-reply-post'));
      const card = btn.closest('.post-card');
      activateReplyToComment(postId, commentId, username, card);
    });
  });

  rootEl.querySelectorAll('[data-cancel-reply]').forEach((btn) => {
    if (btn.dataset.cancelReplyBound === '1') return;
    btn.dataset.cancelReplyBound = '1';
    btn.addEventListener('click', () => {
      const postId = Number(btn.getAttribute('data-cancel-reply'));
      clearReplyTargetForPost(postId);
    });
  });

  rootEl.querySelectorAll('[data-comment-form]').forEach((form) => {
    const postId = Number(form.getAttribute('data-comment-form'));
    const input = form.querySelector('.comment-input');
    const submitBtn = form.querySelector('.comment-submit');
    const wrap = form.closest('[data-composer-wrap]');
    if (input && wrap) {
      attachMentionAutocomplete(input, wrap);
    }
    if (form.dataset.submitBound === '1') return;
    form.dataset.submitBound = '1';

    input?.addEventListener('input', () => {
      submitBtn.disabled = !input.value.trim();
      syncReplyTargetWithInput(postId, input);
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const content = input.value.trim();
      if (!content) return;
      submitBtn.disabled = true;
      const parentCommentId = state.replyTargetByPost[postId]?.parentCommentId || null;
      await handleAddComment(postId, content, input, parentCommentId);
    });
  });
}

function bindUserInteractionButtons(rootEl) {
  rootEl.querySelectorAll('[data-open-profile]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const username = el.getAttribute('data-open-profile');
      closeModal();
      navigateTo('profile', username);
    });
  });

  rootEl.querySelectorAll('[data-follow-btn]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const targetId = Number(btn.getAttribute('data-follow-btn'));
      await handleToggleFollow(targetId, btn);
    });
  });
}

function findPostById(postId) {
  return (
    state.feedPosts.find((p) => p.id === postId) ||
    state.explorePosts.find((p) => p.id === postId) ||
    state.profilePosts.find((p) => p.id === postId)
  );
}

function syncPostInLists(postId, updater) {
  [state.feedPosts, state.explorePosts, state.profilePosts].forEach((list) => {
    const item = list.find((p) => p.id === postId);
    if (item) updater(item);
  });
}

async function handleToggleLike(postId) {
  if (pendingLikeIds.has(postId)) return;
  const post = findPostById(postId);
  if (!post) return;

  // Reflect the tap immediately; reconcile with the server response in the background.
  const previousLiked = Boolean(post.isLiked);
  const previousCount = Number(post.likesCount || 0);
  const nextLiked = !previousLiked;
  const nextCount = Math.max(0, previousCount + (nextLiked ? 1 : -1));
  const applyLikeState = (liked, count) => {
    syncPostInLists(postId, (item) => {
      item.isLiked = liked;
      item.likesCount = count;
    });
    document.querySelectorAll(`[data-like-post="${postId}"]`).forEach((btn) => {
      btn.classList.toggle('liked', liked);
      btn.setAttribute('aria-label', liked ? 'Unlike' : 'Like');
    });
    document.querySelectorAll(`[data-likes-label="${postId}"]`).forEach((el) => {
      el.textContent = `${count} ${count === 1 ? 'like' : 'likes'}`;
    });
  };

  pendingLikeIds.add(postId);
  applyLikeState(nextLiked, nextCount);
  try {
    const res = await api.toggleLike(postId);
    applyLikeState(Boolean(res.liked), Number(res.likesCount || 0));
  } catch (err) {
    applyLikeState(previousLiked, previousCount);
    showToast(err.message, 'error');
  } finally {
    pendingLikeIds.delete(postId);
  }
}

function updateFeedViewCommentsButton(postId) {
  const post = findPostById(postId);
  const count = post?.comments?.length ?? post?.commentsCount ?? 0;
  document.querySelectorAll(`[data-open-comments="${postId}"]`).forEach((btn) => {
    if (!count) {
      btn.style.display = 'none';
      btn.innerHTML = '';
    } else {
      btn.style.display = 'inline-block';
      btn.innerHTML =
        count > 2
          ? `View all <span class="tabular-nums">${count}</span> comments`
          : `View comments (<span class="tabular-nums">${count}</span>)`;
    }
  });
}

async function handleAddComment(postId, content, inputEl, parentCommentId = null) {
  try {
    const res = await api.addComment(postId, content, parentCommentId);
    clearReplyTargetForPost(postId);

    syncPostInLists(postId, (post) => {
      if (!Array.isArray(post.comments)) post.comments = [];
      if (!post.comments.some((c) => Number(c.id) === Number(res.comment.id))) {
        post.comments.push(res.comment);
      }
      post.commentsCount = Math.max(res.commentsCount, post.comments.length);
    });

    if (inputEl) {
      inputEl.value = '';
    }

    // Update feed card comment list & button if visible
    const feedList = document.querySelector(`.post-card [data-comments-list="${postId}"]`);
    if (feedList) {
      const post = findPostById(postId);
      const preview = (post?.comments || []).slice(-2);
      feedList.innerHTML = preview.map((c) => renderCommentRowHtml(c, postId)).join('');
      bindPostCardEvents(feedList.closest('.post-card'));
    }
    updateFeedViewCommentsButton(postId);

    // Update serene All-Comments sheet if open
    const sereneList = document.getElementById(`all-comments-list-${postId}`);
    if (sereneList) {
      const post = findPostById(postId);
      const allComments = post?.comments || [res.comment];
      renderSereneCommentsThread(sereneList, allComments, postId, res.comment.id);
      const titleEl = document.querySelector('.modal-title');
      if (titleEl) {
        titleEl.textContent = `Comments (${allComments.length})`;
      }
      const newRow = sereneList.querySelector(`[data-comment-id="${res.comment.id}"]`);
      newRow?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // Update post detail modal comment list if open
    const modalList = document.getElementById(`modal-comments-list-${postId}`);
    if (modalList && !modalList.querySelector(`[data-comment-id="${res.comment.id}"]`)) {
      const existingEmpty = modalList.querySelector('[data-empty-comments]');
      if (existingEmpty) existingEmpty.remove();
      modalList.insertAdjacentHTML('beforeend', renderModalCommentRow(res.comment, postId));
      bindModalCommentEvents(modalList, postId);
      modalList.scrollTop = modalList.scrollHeight;
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleDeleteComment(commentId) {
  try {
    const res = await api.deleteComment(commentId);
    syncPostInLists(res.postId, (post) => {
      if (Array.isArray(post.comments)) {
        post.comments = post.comments.filter((c) => c.id !== commentId);
      }
      post.commentsCount = res.commentsCount;
    });

    document.querySelectorAll(`[data-comment-id="${commentId}"]`).forEach((el) => el.remove());

    const post = findPostById(res.postId);
    const feedList = document.querySelector(`.post-card [data-comments-list="${res.postId}"]`);
    if (feedList && post) {
      const preview = (post.comments || []).slice(-2);
      feedList.innerHTML = preview.map((c) => renderCommentRowHtml(c, res.postId)).join('');
      bindPostCardEvents(feedList.closest('.post-card'));
    }
    updateFeedViewCommentsButton(res.postId);

    const sereneList = document.getElementById(`all-comments-list-${res.postId}`);
    if (sereneList && post) {
      renderSereneCommentsThread(sereneList, post.comments || [], res.postId);
      const titleEl = document.querySelector('.modal-title');
      if (titleEl) {
        titleEl.textContent = `Comments (${(post.comments || []).length})`;
      }
    }

    const modalList = document.getElementById(`modal-comments-list-${res.postId}`);
    if (modalList && !modalList.querySelector('[data-comment-id]') && !modalList.querySelector('[data-empty-comments]')) {
      modalList.insertAdjacentHTML(
        'beforeend',
        `<p data-empty-comments style="font-size:13px;color:var(--text-muted);margin:8px 0;">No comments yet. Start the conversation.</p>`
      );
    }

    showToast('Comment deleted.');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleToggleFollow(targetUserId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await api.toggleFollow(targetUserId);

    // Update all matching follow buttons on page
    document.querySelectorAll(`[data-follow-btn="${targetUserId}"]`).forEach((b) => {
      b.textContent = res.following ? 'Following' : 'Follow';
      b.classList.toggle('btn-primary', !res.following);
      b.classList.toggle('btn-secondary', res.following);
      b.disabled = false;
    });

    // Update state arrays
    [state.suggestedUsers, state.searchResults].forEach((list) => {
      const u = list.find((item) => item.id === targetUserId);
      if (u) {
        u.isFollowing = res.following;
        u.followersCount = res.followersCount;
      }
    });

    if (state.profileData && state.profileData.id === targetUserId) {
      state.profileData.isFollowing = res.following;
      state.profileData.followersCount = res.followersCount;
      const countEl = document.getElementById('profile-followers-count');
      if (countEl) countEl.textContent = String(res.followersCount);
    }

    if (state.user) {
      state.user.followingCount += res.following ? 1 : -1;
      if (state.profileData && state.profileData.isOwnProfile) {
        state.profileData.followingCount = Math.max(0, state.user.followingCount);
        const followingEl = document.getElementById('profile-following-count');
        if (followingEl) followingEl.textContent = String(state.profileData.followingCount);
      }
    }
  } catch (err) {
    if (btnEl) btnEl.disabled = false;
    showToast(err.message, 'error');
  }
}

// ==================== Create, Edit, Delete, Detail Modals ====================
function openCreatePostModal() {
  let selectedFile = null;
  let previewObjectUrl = null;

  openModal({
    title: 'Create New Post',
    bodyHtml: `
      <form id="create-post-form">
        <div id="create-post-error"></div>
        <div class="upload-dropzone" id="upload-dropzone" tabindex="0" role="button" aria-label="Choose an image from your device">
          <input type="file" id="post-image-input" accept="image/jpeg,image/png,image/webp,image/gif" hidden />
          <div id="upload-placeholder">
            <div style="color:var(--text-secondary);margin-bottom:8px;">${icons.image}</div>
            <div style="font-weight:600;margin-bottom:4px;">Select an image from your device</div>
            <div style="font-size:12.5px;color:var(--text-muted);">JPEG, PNG, WebP, or GIF · Max 5 MB</div>
          </div>
          <div id="upload-preview-wrap" style="display:none;">
            <img id="upload-preview-img" class="upload-preview" alt="Selected post preview" />
            <button type="button" class="btn btn-secondary btn-sm" id="change-image-btn">Choose different photo</button>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" for="post-caption-input">Caption</label>
          <textarea
            id="post-caption-input"
            class="form-textarea"
            maxlength="2200"
            placeholder="Write a caption for your post..."
          ></textarea>
          <div class="form-hint" id="caption-char-count">0 / 2,200</div>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button type="button" class="btn btn-secondary" id="cancel-create-btn">Cancel</button>
          <button type="submit" class="btn btn-primary" id="submit-create-btn">Share Post</button>
        </div>
      </form>
    `,
    onMount: () => {
      const dropzone = document.getElementById('upload-dropzone');
      const fileInput = document.getElementById('post-image-input');
      const previewWrap = document.getElementById('upload-preview-wrap');
      const placeholder = document.getElementById('upload-placeholder');
      const previewImg = document.getElementById('upload-preview-img');
      const captionInput = document.getElementById('post-caption-input');
      const charCount = document.getElementById('caption-char-count');
      const errorBox = document.getElementById('create-post-error');

      function handleFileSelection(file) {
        errorBox.innerHTML = '';
        if (!file) return;
        const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
        if (!allowedTypes.includes(file.type)) {
          errorBox.innerHTML = `<div class="alert-banner error">Please choose a JPEG, PNG, WebP, or GIF image.</div>`;
          return;
        }
        if (file.size > 5 * 1024 * 1024) {
          errorBox.innerHTML = `<div class="alert-banner error">Image must be 5 MB or smaller.</div>`;
          return;
        }
        selectedFile = file;
        if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
        previewObjectUrl = URL.createObjectURL(file);
        previewImg.src = previewObjectUrl;
        placeholder.style.display = 'none';
        previewWrap.style.display = 'block';
      }

      dropzone.addEventListener('click', (e) => {
        if (e.target.id !== 'change-image-btn') {
          fileInput.click();
        }
      });
      document.getElementById('change-image-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        fileInput.click();
      });
      dropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fileInput.click();
        }
      });
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        if (e.dataTransfer?.files?.[0]) {
          handleFileSelection(e.dataTransfer.files[0]);
        }
      });

      fileInput.addEventListener('change', () => {
        if (fileInput.files?.[0]) {
          handleFileSelection(fileInput.files[0]);
        }
      });

      captionInput.addEventListener('input', () => {
        charCount.textContent = `${captionInput.value.length} / 2,200`;
      });

      document.getElementById('cancel-create-btn')?.addEventListener('click', closeModal);

      document.getElementById('create-post-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        errorBox.innerHTML = '';
        if (!selectedFile) {
          errorBox.innerHTML = `<div class="alert-banner error">Please select an image before publishing.</div>`;
          return;
        }

        const btn = document.getElementById('submit-create-btn');
        btn.disabled = true;
        btn.textContent = 'Publishing...';

        const fd = new FormData();
        fd.append('image', selectedFile);
        fd.append('caption', captionInput.value.trim());

        try {
          const res = await api.createPost(fd);
          if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
          closeModal();
          showToast('Post published!', 'success');
          if (state.user) state.user.postsCount += 1;

          if (state.activeView === 'feed') {
            if (!state.feedPosts.some((p) => p.id === res.post.id)) {
              state.feedPosts.unshift(res.post);
            }
            renderFeedContent();
          } else if (state.activeView === 'profile' && state.profileUsername === state.user.username) {
            await loadProfileData(state.user.username);
          } else if (state.activeView === 'explore') {
            await loadExploreData();
          } else {
            await navigateTo('feed');
          }
        } catch (err) {
          errorBox.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = 'Share Post';
        }
      });
    },
  });
}

function openEditCaptionModal(post) {
  openModal({
    title: 'Edit Caption',
    bodyHtml: `
      <form id="edit-caption-form">
        <div id="edit-caption-error"></div>
        <div class="form-group">
          <label class="form-label" for="edit-caption-textarea">Caption</label>
          <textarea id="edit-caption-textarea" class="form-textarea" maxlength="2200">${escapeHtml(post.caption || '')}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button type="button" class="btn btn-secondary" id="cancel-edit-post">Cancel</button>
          <button type="submit" class="btn btn-primary" id="save-edit-post">Save Changes</button>
        </div>
      </form>
    `,
    onMount: () => {
      document.getElementById('cancel-edit-post')?.addEventListener('click', closeModal);
      document.getElementById('edit-caption-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const textarea = document.getElementById('edit-caption-textarea');
        const nextCaption = textarea.value.trim();
        const btn = document.getElementById('save-edit-post');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        try {
          await api.updatePost(post.id, nextCaption);
          syncPostInLists(post.id, (p) => {
            p.caption = nextCaption;
          });
          document.querySelectorAll(`[data-caption-text="${post.id}"]`).forEach((el) => {
            if (nextCaption) {
              el.style.display = 'block';
              el.innerHTML = `<span class="post-caption-author" data-open-profile="${escapeHtml(post.authorUsername)}">${escapeHtml(post.authorUsername)}</span><span>${escapeHtml(nextCaption)}</span>`;
            } else {
              el.style.display = 'none';
            }
          });
          closeModal();
          showToast('Caption updated.', 'success');
        } catch (err) {
          document.getElementById('edit-caption-error').innerHTML =
            `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = 'Save Changes';
        }
      });
    },
  });
}

function openDeletePostConfirmModal(postId) {
  openModal({
    title: 'Delete Post',
    bodyHtml: `
      <p style="margin:0 0 20px;color:var(--text-secondary);">
        Are you sure you want to permanently delete this post? All likes and comments on it will also be removed.
      </p>
      <div style="display:flex;justify-content:flex-end;gap:10px;">
        <button type="button" class="btn btn-secondary" id="cancel-delete-post">Cancel</button>
        <button type="button" class="btn btn-danger" id="confirm-delete-post">Delete Post</button>
      </div>
    `,
    onMount: () => {
      document.getElementById('cancel-delete-post')?.addEventListener('click', closeModal);
      document.getElementById('confirm-delete-post')?.addEventListener('click', async () => {
        const btn = document.getElementById('confirm-delete-post');
        btn.disabled = true;
        btn.textContent = 'Deleting...';
        try {
          await api.deletePost(postId);
          state.feedPosts = state.feedPosts.filter((p) => p.id !== postId);
          state.explorePosts = state.explorePosts.filter((p) => p.id !== postId);
          state.profilePosts = state.profilePosts.filter((p) => p.id !== postId);
          if (state.profileData && state.profileData.isOwnProfile) {
            state.profileData.postsCount = Math.max(0, state.profileData.postsCount - 1);
          }
          closeModal();
          showToast('Post deleted.');
          if (state.activeView === 'feed') renderFeedContent();
          else if (state.activeView === 'explore') renderExploreView();
          else if (state.activeView === 'profile') renderProfileView();
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = 'Delete Post';
        }
      });
    },
  });
}

function renderModalCommentRow(c, postId, highlightCommentId = null) {
  const isHighlighted = highlightCommentId && Number(c.id) === Number(highlightCommentId);
  return `
    <div class="comment-row ${isHighlighted ? 'comment-highlighted' : ''}" data-comment-id="${c.id}" style="align-items:flex-start;">
      <div style="display:flex;gap:10px;min-width:0;flex:1;">
        <button type="button" data-open-profile="${escapeHtml(c.authorUsername)}" style="padding:0;">
          ${renderAvatar(c.authorAvatarUrl, c.authorFullName, 'avatar-sm')}
        </button>
        <div class="comment-text">
          <span class="comment-author" data-open-profile="${escapeHtml(c.authorUsername)}">${escapeHtml(c.authorUsername)}</span>
          <span>${renderCommentContent(c.content, c.mentions)}</span>
          <div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;">${escapeHtml(formatRelativeTime(c.createdAt))}</div>
        </div>
      </div>
      <div class="comment-actions-inline">
        <button type="button" class="comment-reply-btn" data-reply-comment="${c.id}" data-reply-username="${escapeHtml(c.authorUsername)}" data-reply-post="${postId}">Reply</button>
        ${
          c.isOwner
            ? `<button type="button" class="comment-delete-btn" data-delete-comment="${c.id}">Delete</button>`
            : ''
        }
      </div>
    </div>
  `;
}

function bindModalCommentEvents(container, postId) {
  bindUserInteractionButtons(container);
  container.querySelectorAll('[data-delete-comment]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
      handleDeleteComment(Number(btn.getAttribute('data-delete-comment')));
    });
  });
  container.querySelectorAll('[data-reply-comment]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
      const commentId = Number(btn.getAttribute('data-reply-comment'));
      const username = btn.getAttribute('data-reply-username');
      const targetPostId = Number(btn.getAttribute('data-reply-post')) || postId;
      const modalBody = document.getElementById('modal-body-content');
      activateReplyToComment(targetPostId, commentId, username, modalBody);
    });
  });
}

function organizeCommentsTree(comments = []) {
  const byId = new Map();
  comments.forEach((c) => byId.set(Number(c.id), c));

  const childrenMap = new Map();
  const roots = [];

  comments.forEach((c) => {
    const parentId = c.parentCommentId ? Number(c.parentCommentId) : null;
    if (parentId && byId.has(parentId) && parentId !== Number(c.id)) {
      let rootId = parentId;
      const visited = new Set([Number(c.id)]);
      while (rootId && byId.has(rootId) && !visited.has(rootId)) {
        visited.add(rootId);
        const parentObj = byId.get(rootId);
        if (parentObj.parentCommentId && byId.has(Number(parentObj.parentCommentId))) {
          rootId = Number(parentObj.parentCommentId);
        } else {
          break;
        }
      }
      if (!childrenMap.has(rootId)) childrenMap.set(rootId, []);
      childrenMap.get(rootId).push(c);
    } else {
      roots.push(c);
    }
  });

  const ordered = [];
  roots.forEach((root) => {
    ordered.push({ comment: root, isReply: false });
    const replies = childrenMap.get(Number(root.id)) || [];
    replies.forEach((reply) => {
      ordered.push({ comment: reply, isReply: true });
    });
  });
  return ordered;
}

function renderSereneCommentHtml(c, postId, isReply = false, highlightCommentId = null) {
  const isHighlighted = highlightCommentId && Number(c.id) === Number(highlightCommentId);
  return `
    <div class="serene-comment-item ${isReply ? 'is-reply' : ''} ${isHighlighted ? 'comment-highlighted' : ''}" data-comment-id="${c.id}">
      <button type="button" data-open-profile="${escapeHtml(c.authorUsername)}" style="padding:0;flex-shrink:0;">
        ${renderAvatar(c.authorAvatarUrl, c.authorFullName, 'avatar-sm')}
      </button>
      <div class="serene-comment-body">
        <div class="serene-comment-top">
          <button type="button" class="comment-author" data-open-profile="${escapeHtml(c.authorUsername)}" style="padding:0;font-size:13.5px;">
            @${escapeHtml(c.authorUsername)}
          </button>
          <span style="font-size:11.5px;color:var(--text-muted);flex-shrink:0;">${escapeHtml(formatRelativeTime(c.createdAt))}</span>
        </div>
        <div class="comment-text" style="font-size:14px;line-height:1.5;">
          ${renderCommentContent(c.content, c.mentions)}
        </div>
        <div class="serene-comment-meta">
          <button type="button" class="comment-reply-btn" style="padding:2px 0;" data-reply-comment="${c.id}" data-reply-username="${escapeHtml(c.authorUsername)}" data-reply-post="${postId}">
            Reply
          </button>
          ${
            c.isOwner
              ? `<button type="button" class="comment-delete-btn" style="padding:2px 0;" data-delete-comment="${c.id}">Delete</button>`
              : ''
          }
        </div>
      </div>
    </div>
  `;
}

function renderSereneCommentsThread(listEl, comments, postId, highlightCommentId = null) {
  if (!listEl) return;
  if (!comments.length) {
    listEl.innerHTML = `
      <div data-empty-comments style="margin:auto;text-align:center;padding:48px 20px;">
        <div class="empty-state-icon">${icons.comment}</div>
        <h3 style="margin:0 0 6px;font-family:var(--font-display);font-size:16px;">A quiet thread</h3>
        <p style="margin:0;color:var(--text-secondary);font-size:13.5px;">
          No comments yet. Share a thoughtful note below.
        </p>
      </div>
    `;
    return;
  }

  const organized = organizeCommentsTree(comments);
  listEl.innerHTML = organized
    .map(({ comment, isReply }) =>
      renderSereneCommentHtml(comment, postId, isReply, highlightCommentId)
    )
    .join('');

  bindModalCommentEvents(listEl, postId);
}

async function openAllCommentsModal(postId, highlightCommentId = null) {
  let post = findPostById(postId);

  openModal({
    title: 'Comments',
    bodyHtml: `<div class="loading-state"><span class="spinner"></span><span>Loading comments...</span></div>`,
  });

  let comments = [];
  try {
    if (!post) {
      const [postRes, commentsRes] = await Promise.all([
        api.getPost(postId),
        api.getComments(postId),
      ]);
      post = postRes.post;
      comments = Array.isArray(commentsRes.comments) ? commentsRes.comments : [];
    } else {
      const commentsRes = await api.getComments(postId);
      comments = Array.isArray(commentsRes.comments) ? commentsRes.comments : [];
    }

    syncPostInLists(postId, (p) => {
      p.comments = comments;
      p.commentsCount = comments.length;
    });

    const feedList = document.querySelector(`.post-card [data-comments-list="${postId}"]`);
    if (feedList) {
      const preview = comments.slice(-2);
      feedList.innerHTML = preview.map((c) => renderCommentRowHtml(c, postId)).join('');
      bindPostCardEvents(feedList.closest('.post-card'));
    }
    updateFeedViewCommentsButton(postId);
  } catch (err) {
    openModal({
      title: 'Comments Unavailable',
      bodyHtml: `<div class="alert-banner error">${escapeHtml(err.message)}</div>`,
    });
    return;
  }

  openModal({
    title: `Comments (${comments.length})`,
    bodyHtml: `
      <div class="comments-sheet">
        <div class="comments-post-context">
          <button type="button" data-open-profile="${escapeHtml(post.authorUsername)}" style="padding:0;flex-shrink:0;">
            ${renderAvatar(post.authorAvatarUrl, post.authorFullName, 'avatar-sm')}
          </button>
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;">
              <button type="button" class="comment-author" data-open-profile="${escapeHtml(post.authorUsername)}" style="padding:0;font-size:13.5px;">
                @${escapeHtml(post.authorUsername)}
              </button>
              <span style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(formatRelativeTime(post.createdAt))}</span>
            </div>
            ${
              post.caption
                ? `<p class="comments-post-caption">${escapeHtml(post.caption)}</p>`
                : `<p class="comments-post-caption" style="color:var(--text-muted);">Photo post</p>`
            }
          </div>
        </div>

        <div class="comments-thread-scroll" id="all-comments-list-${post.id}"></div>

        <div class="comments-composer-dock">
          <div class="comment-composer-wrap" data-composer-wrap="${post.id}">
            ${renderReplyIndicatorHtml(post.id)}
            <form class="comment-form" id="all-comments-form">
              <input
                type="text"
                class="comment-input"
                id="all-comments-input"
                placeholder="Write a comment... Use @ to mention"
                maxlength="500"
                autocomplete="off"
              />
              <button type="submit" class="comment-submit" id="all-comments-submit" disabled>Post</button>
            </form>
          </div>
        </div>
      </div>
    `,
    onMount: (bodyEl) => {
      bodyEl.style.padding = '0';
      bodyEl.style.overflow = 'hidden';

      bindUserInteractionButtons(bodyEl);

      const listEl = document.getElementById(`all-comments-list-${post.id}`);
      renderSereneCommentsThread(listEl, comments, post.id, highlightCommentId);

      if (highlightCommentId && listEl) {
        const targetEl = listEl.querySelector(`[data-comment-id="${highlightCommentId}"]`);
        targetEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }

      bodyEl.querySelector(`[data-cancel-reply="${post.id}"]`)?.addEventListener('click', () => {
        clearReplyTargetForPost(post.id);
      });

      const input = document.getElementById('all-comments-input');
      const submitBtn = document.getElementById('all-comments-submit');
      const wrap = bodyEl.querySelector(`[data-composer-wrap="${post.id}"]`);
      if (input && wrap) {
        attachMentionAutocomplete(input, wrap);
      }

      const activeReply = state.replyTargetByPost[post.id];
      if (input && activeReply && !input.value.trim()) {
        input.value = `@${activeReply.username} `;
        submitBtn.disabled = false;
      }

      input?.addEventListener('input', () => {
        submitBtn.disabled = !input.value.trim();
        syncReplyTargetWithInput(post.id, input);
      });

      document.getElementById('all-comments-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const content = input.value.trim();
        if (!content) return;
        submitBtn.disabled = true;
        const parentCommentId = state.replyTargetByPost[post.id]?.parentCommentId || null;
        await handleAddComment(post.id, content, input, parentCommentId);
      });
    },
  });
}

async function openPostDetailModal(postId, highlightCommentId = null) {
  openModal({
    title: 'Post',
    wide: true,
    bodyHtml: `<div class="loading-state"><span class="spinner"></span><span>Loading post...</span></div>`,
  });

  try {
    const [res, commentsRes] = await Promise.all([
      api.getPost(postId),
      api.getComments(postId),
    ]);
    const post = res.post;
    post.comments = Array.isArray(commentsRes.comments) ? commentsRes.comments : post.comments || [];
    post.commentsCount = post.comments.length;

    syncPostInLists(postId, (p) => {
      p.comments = post.comments;
      p.commentsCount = post.commentsCount;
      p.likesCount = post.likesCount;
      p.isLiked = post.isLiked;
      p.caption = post.caption;
    });

    const feedList = document.querySelector(`.post-card [data-comments-list="${postId}"]`);
    if (feedList) {
      const preview = post.comments.slice(-2);
      feedList.innerHTML = preview.map((c) => renderCommentRowHtml(c, postId)).join('');
      bindPostCardEvents(feedList.closest('.post-card'));
    }
    updateFeedViewCommentsButton(postId);

    const safeImg = sanitizeUrl(post.imageUrl);

    openModal({
      title: `Post by @${post.authorUsername}`,
      wide: true,
      bodyHtml: `
        <div class="post-detail-split">
          <div class="post-detail-media">
            ${
              safeImg
                ? `<img src="${escapeHtml(safeImg)}" alt="${escapeHtml(post.caption || 'Post image')}" referrerpolicy="no-referrer" />`
                : `<div class="media-fallback">Image unavailable</div>`
            }
          </div>
          <div class="post-detail-sidebar">
            <div class="post-header" style="border-bottom:1px solid var(--border-hairline);">
              <button type="button" class="post-author-btn" data-open-profile="${escapeHtml(post.authorUsername)}">
                ${renderAvatar(post.authorAvatarUrl, post.authorFullName, 'avatar-sm')}
                <div class="post-author-meta">
                  <span class="post-author-name">${escapeHtml(post.authorUsername)}</span>
                  <span class="post-author-sub">${escapeHtml(post.authorFullName)} · ${escapeHtml(formatRelativeTime(post.createdAt))}</span>
                </div>
              </button>
              ${
                post.isOwner
                  ? `
                <div class="post-owner-actions">
                  <button type="button" class="icon-btn" id="modal-edit-post-btn" aria-label="Edit caption">${icons.edit}</button>
                  <button type="button" class="icon-btn" id="modal-delete-post-btn" aria-label="Delete post" style="color:var(--accent-danger);">${icons.trash}</button>
                </div>
              `
                  : ''
              }
            </div>

            <div class="post-detail-comments" id="modal-comments-list-${post.id}">
              ${
                post.caption
                  ? `
                <div class="comment-row" style="padding-bottom:10px;border-bottom:1px solid var(--border-hairline);">
                  <div style="display:flex;gap:10px;">
                    ${renderAvatar(post.authorAvatarUrl, post.authorFullName, 'avatar-sm')}
                    <div class="comment-text">
                      <span class="comment-author" data-open-profile="${escapeHtml(post.authorUsername)}">${escapeHtml(post.authorUsername)}</span>
                      <span>${escapeHtml(post.caption)}</span>
                    </div>
                  </div>
                </div>
              `
                  : ''
              }
              ${
                post.comments.length
                  ? post.comments.map((c) => renderModalCommentRow(c, post.id, highlightCommentId)).join('')
                  : `<p data-empty-comments style="font-size:13px;color:var(--text-muted);margin:8px 0;">No comments yet. Start the conversation.</p>`
              }
            </div>

            <div style="padding:12px 16px;border-top:1px solid var(--border-hairline);">
              <div class="post-actions" style="margin-bottom:4px;">
                <div class="post-actions-left">
                  <button type="button" class="icon-btn like-btn ${post.isLiked ? 'liked' : ''}" data-like-post="${post.id}" aria-label="Like">
                    ${icons.heart}
                  </button>
                </div>
                <span class="post-likes-count tabular-nums" data-likes-label="${post.id}" style="margin:0;">
                  ${post.likesCount} ${post.likesCount === 1 ? 'like' : 'likes'}
                </span>
              </div>

              <div class="comment-composer-wrap" data-composer-wrap="${post.id}">
                ${renderReplyIndicatorHtml(post.id)}
                <form class="comment-form" id="modal-comment-form">
                  <input type="text" class="comment-input" id="modal-comment-input" placeholder="Add a comment... Use @ to mention" maxlength="500" autocomplete="off" />
                  <button type="submit" class="comment-submit" id="modal-comment-submit" disabled>Post</button>
                </form>
              </div>
            </div>
          </div>
        </div>
      `,
      onMount: (bodyEl) => {
        bodyEl.style.padding = '0';
        bindModalCommentEvents(bodyEl, post.id);

        if (highlightCommentId) {
          const targetEl = bodyEl.querySelector(`[data-comment-id="${highlightCommentId}"]`);
          targetEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        bodyEl.querySelector(`[data-like-post="${post.id}"]`)?.addEventListener('click', () => {
          handleToggleLike(post.id);
        });

        document.getElementById('modal-edit-post-btn')?.addEventListener('click', () => {
          openEditCaptionModal(post);
        });
        document.getElementById('modal-delete-post-btn')?.addEventListener('click', () => {
          openDeletePostConfirmModal(post.id);
        });

        bodyEl.querySelector(`[data-cancel-reply="${post.id}"]`)?.addEventListener('click', () => {
          clearReplyTargetForPost(post.id);
        });

        const input = document.getElementById('modal-comment-input');
        const submitBtn = document.getElementById('modal-comment-submit');
        const wrap = bodyEl.querySelector(`[data-composer-wrap="${post.id}"]`);
        if (input && wrap) {
          attachMentionAutocomplete(input, wrap);
        }
        input?.addEventListener('input', () => {
          submitBtn.disabled = !input.value.trim();
          syncReplyTargetWithInput(post.id, input);
        });
        document.getElementById('modal-comment-form')?.addEventListener('submit', async (e) => {
          e.preventDefault();
          const content = input.value.trim();
          if (!content) return;
          submitBtn.disabled = true;
          const parentCommentId = state.replyTargetByPost[post.id]?.parentCommentId || null;
          await handleAddComment(post.id, content, input, parentCommentId);
        });
      },
    });
  } catch (err) {
    openModal({
      title: 'Post Unavailable',
      bodyHtml: `<div class="alert-banner error">${escapeHtml(err.message)}</div>`,
    });
  }
}

// ==================== Search & Explore ====================
function renderSearchResults() {
  const listEl = document.getElementById('search-results-list');
  if (!listEl) return;

  if (!state.searchResults.length) {
    listEl.innerHTML = `
      <div style="text-align:center;padding:24px;color:var(--text-secondary);">
        No matching users found${state.searchQuery ? ` for "${escapeHtml(state.searchQuery)}"` : ''}.
      </div>
    `;
    return;
  }

  listEl.innerHTML = state.searchResults
    .map(
      (u) => `
    <div class="user-row" style="padding:10px 4px;border-bottom:1px solid var(--border-hairline);">
      <button type="button" class="user-row-info" data-open-profile="${escapeHtml(u.username)}">
        ${renderAvatar(u.avatarUrl, u.fullName, 'avatar-md')}
        <div class="user-row-text">
          <span class="user-row-name">${escapeHtml(u.fullName)}</span>
          <span class="user-row-sub">@${escapeHtml(u.username)} · <span class="tabular-nums">${u.followersCount}</span> followers</span>
        </div>
      </button>
      ${
        u.id !== state.user.id
          ? `<button type="button" class="btn btn-sm ${u.isFollowing ? 'btn-secondary' : 'btn-primary'}" data-follow-btn="${u.id}">
              ${u.isFollowing ? 'Following' : 'Follow'}
            </button>`
          : `<span style="font-size:12px;color:var(--text-muted);">You</span>`
      }
    </div>
  `
    )
    .join('');

  bindUserInteractionButtons(listEl);
}

function renderExploreView() {
  const root = document.getElementById('view-root');
  if (!root) return;

  const suggestedSection = state.suggestedUsers.length
    ? `
    <section class="explore-suggestions">
      <div class="feed-header" style="margin-bottom:12px;">
        <h2 style="font-family:var(--font-display);font-size:17px;margin:0;">Suggested Creators</h2>
      </div>
      <div class="suggested-strip">
        ${state.suggestedUsers
          .slice(0, 4)
          .map(
            (u) => `
          <div class="suggested-card">
            <button type="button" data-open-profile="${escapeHtml(u.username)}" style="display:flex;flex-direction:column;align-items:center;gap:8px;width:100%;">
              ${renderAvatar(u.avatarUrl, u.fullName, 'avatar-md')}
              <div style="width:100%;">
                <div class="user-row-name">${escapeHtml(u.fullName)}</div>
                <div class="user-row-sub">@${escapeHtml(u.username)}</div>
              </div>
            </button>
            <button type="button" class="btn btn-sm ${u.isFollowing ? 'btn-secondary' : 'btn-primary'}" data-follow-btn="${u.id}" style="width:100%;">
              ${u.isFollowing ? 'Following' : 'Follow'}
            </button>
          </div>
        `
          )
          .join('')}
      </div>
    </section>
  `
    : '';

  const gridHtml = state.explorePosts.length
    ? `
    <div class="photo-grid">
      ${state.explorePosts
        .map((p) => {
          const safeImg = sanitizeUrl(p.imageUrl);
          return `
          <button type="button" class="photo-tile" data-open-post="${p.id}" aria-label="View post by ${escapeHtml(p.authorUsername)}">
            ${
              safeImg
                ? `<img src="${escapeHtml(safeImg)}" alt="${escapeHtml(p.caption || 'Explore photo')}" loading="lazy" referrerpolicy="no-referrer" />`
                : `<div class="media-fallback">Photo</div>`
            }
            <div class="photo-tile-overlay">
              <span class="photo-tile-stat">${icons.heart} <span class="tabular-nums">${p.likesCount}</span></span>
              <span class="photo-tile-stat">${icons.comment} <span class="tabular-nums">${p.commentsCount}</span></span>
            </div>
          </button>
        `;
        })
        .join('')}
    </div>
  `
    : `
    <div class="empty-state">
      <h3>Nothing to explore yet</h3>
      <p>Publish a post to start filling the community gallery.</p>
      <button type="button" class="btn btn-primary" id="explore-create-btn">Create Post</button>
    </div>
  `;

  root.innerHTML = `
    <div class="page-container">
      <div class="feed-header">
        <h1 class="page-title">Explore</h1>
      </div>
      ${suggestedSection}
      <section>
        <h2 style="font-family:var(--font-display);font-size:17px;margin:0 0 14px;">Community Posts</h2>
        ${gridHtml}
      </section>
    </div>
  `;

  bindUserInteractionButtons(root);
  root.querySelectorAll('[data-open-post]').forEach((btn) => {
    btn.addEventListener('click', () => openPostDetailModal(Number(btn.getAttribute('data-open-post'))));
  });
  document.getElementById('explore-create-btn')?.addEventListener('click', openCreatePostModal);
}

// ==================== Direct Messaging ====================
const COMMON_EMOJIS = [
  '😀', '😂', '😍', '🥳', '🔥', '🙌', '👏', '💯',
  '❤️', '💙', '✨', '🎉', '🙏', '😎', '🤔', '😅',
  '😭', '🤩', '👍', '👌', '📸', '🎨', '☕', '🌟',
];

let activeMsgMenuCloseFn = null;

function closeMessageContextMenu() {
  if (typeof activeMsgMenuCloseFn === 'function') {
    const fn = activeMsgMenuCloseFn;
    activeMsgMenuCloseFn = null;
    fn();
  }
  document.querySelectorAll('.msg-context-backdrop, .msg-context-menu').forEach((el) => el.remove());
  document.querySelectorAll('.msg-more-btn[aria-expanded="true"]').forEach((btn) => {
    btn.setAttribute('aria-expanded', 'false');
  });
}

async function loadMessagesData(targetConversationId = null, options = {}) {
  const root = document.getElementById('view-root');
  if (!root) return;

  if (options.useCache && state.messagesLoaded && !state.messagesDirty) {
    if (targetConversationId) {
      state.activeConversationId = Number(targetConversationId);
    } else if (!state.activeConversationId && window.innerWidth >= 768 && state.conversations.length > 0) {
      state.activeConversationId = state.conversations[0].id;
    }
    renderMessagesView();
    if (state.activeConversationId) {
      await selectConversation(state.activeConversationId, { scrollToMessageId: options.scrollToMessageId });
    }
    return;
  }

  if (state.messagesLoading) return;
  state.messagesLoading = true;

  if (!state.messagesLoaded && !options.silent) {
    root.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Loading messages...</span></div>`;
  }

  try {
    const res = await api.getConversations();
    state.conversations = res.conversations || [];
    state.conversations.forEach((c) => {
      if (c.participant?.isOnline) {
        state.onlineUserIds.add(c.participant.id);
      }
    });
    state.messagesLoaded = true;
    state.messagesDirty = false;

    if (targetConversationId) {
      state.activeConversationId = Number(targetConversationId);
    } else if (!state.activeConversationId && window.innerWidth >= 768 && state.conversations.length > 0) {
      state.activeConversationId = state.conversations[0].id;
    }

    if (state.activeView === 'messages') {
      renderMessagesView();
      if (state.activeConversationId) {
        await selectConversation(state.activeConversationId, { scrollToMessageId: options.scrollToMessageId });
      }
    }
  } catch (err) {
    if (!options.silent && state.activeView === 'messages') {
      root.innerHTML = `<div class="alert-banner error" style="margin:24px;">${escapeHtml(err.message)}</div>`;
    }
  } finally {
    state.messagesLoading = false;
  }
}

function renderAvatarWithPresence(user, sizeClass = 'avatar-md') {
  if (!user) return '';
  const online = state.onlineUserIds.has(user.id) || Boolean(user.isOnline);
  return `
    <span class="avatar-presence-wrap">
      ${renderAvatar(user.avatarUrl, user.fullName, sizeClass)}
      ${online ? `<span class="online-dot" data-presence-dot="${user.id}" title="Online"></span>` : ''}
    </span>
  `;
}

function renderMessagesView() {
  const root = document.getElementById('view-root');
  if (!root) return;
  const hasActive = Boolean(state.activeConversationId);

  root.innerHTML = `
    <div class="messages-shell ${hasActive ? 'has-active-chat' : ''}" id="messages-shell">
      <aside class="conv-list-pane" aria-label="Conversations">
        <div class="conv-header">
          <div class="conv-header-left">
            <button type="button" class="icon-btn" id="inbox-exit-btn" title="Back to main window" aria-label="Back to main window">
              ${icons.back}
            </button>
            <h1 class="page-title" style="font-size:19px;">Messages</h1>
          </div>
          <div class="conv-header-actions">
            <button type="button" class="icon-btn" id="starred-msgs-btn" title="Starred messages" aria-label="Starred messages">
              ${icons.star}
            </button>
            <button type="button" class="btn btn-primary btn-sm" id="new-chat-btn">New Chat</button>
          </div>
        </div>
        <div class="conv-search-wrap">
          <input
            type="search"
            id="conv-filter-input"
            class="form-input"
            style="min-height:38px;padding:6px 12px;"
            placeholder="Filter conversations..."
            value="${escapeHtml(state.chatSearchQuery)}"
            aria-label="Filter conversations"
          />
        </div>
        <div class="conv-items" id="conv-list-items"></div>
      </aside>

      <section class="chat-pane" id="chat-pane" aria-label="Chat conversation"></section>
    </div>
  `;

  document.getElementById('inbox-exit-btn')?.addEventListener('click', () => {
    if (state.activeConversationId) {
      sendWs('typing:stop', { conversationId: state.activeConversationId });
    }
    navigateTo(state.lastNonMessageView || 'feed');
  });
  document.getElementById('starred-msgs-btn')?.addEventListener('click', openStarredMessagesModal);
  document.getElementById('new-chat-btn')?.addEventListener('click', openNewChatModal);
  document.getElementById('conv-filter-input')?.addEventListener('input', (e) => {
    state.chatSearchQuery = e.target.value;
    renderConversationListPane();
  });

  renderConversationListPane();
  renderChatPane();
}

function renderConversationListPane() {
  const listEl = document.getElementById('conv-list-items');
  if (!listEl) return;

  const query = state.chatSearchQuery.trim().toLowerCase();
  const filtered = state.conversations.filter((c) => {
    if (!query || !c.participant) return true;
    return (
      c.participant.username.toLowerCase().includes(query) ||
      c.participant.fullName.toLowerCase().includes(query)
    );
  });

  if (!filtered.length) {
    listEl.innerHTML = `
      <div style="padding:36px 20px;text-align:center;color:var(--text-muted);font-size:13.5px;line-height:1.5;">
        ${
          state.conversations.length
            ? 'No matching conversations.'
            : 'No conversations yet. Click <strong>New Chat</strong> or visit a profile to start messaging.'
        }
      </div>
    `;
    return;
  }

  listEl.innerHTML = filtered
    .map((c) => {
      const p = c.participant;
      const isActive = c.id === state.activeConversationId;
      const isTyping = Boolean(state.typingByConv[c.id]);
      const last = c.lastMessage;
      let previewText = 'Start a conversation';
      if (isTyping) {
        previewText = 'Typing...';
      } else if (last) {
        const prefix = last.senderId === state.user?.id ? 'You: ' : '';
        if (last.content) {
          previewText = `${prefix}${last.content}`;
        } else if (last.imageUrl) {
          previewText = `${prefix}Sent a photo`;
        }
      }
      const timeText = last ? formatRelativeTime(last.createdAt) : '';

      return `
        <button type="button" class="conv-item ${isActive ? 'active' : ''}" data-select-conv="${c.id}">
          ${renderAvatarWithPresence(p, 'avatar-md')}
          <div class="conv-item-body">
            <div class="conv-item-top">
              <span class="conv-item-name">${escapeHtml(p?.fullName || p?.username || 'User')}</span>
              <span class="conv-item-time">${escapeHtml(timeText)}</span>
            </div>
            <div class="conv-item-bottom">
              <span class="conv-item-preview ${isTyping ? 'typing' : c.unreadCount > 0 ? 'unread' : ''}">
                ${escapeHtml(previewText)}
              </span>
              ${
                c.unreadCount > 0
                  ? `<span class="notif-tab-count">${c.unreadCount > 99 ? '99+' : c.unreadCount}</span>`
                  : ''
              }
            </div>
          </div>
        </button>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-select-conv]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const convId = Number(btn.getAttribute('data-select-conv'));
      selectConversation(convId);
    });
  });
}

async function selectConversation(convId, options = {}) {
  closeMessageContextMenu();
  if (state.activeConversationId && state.activeConversationId !== convId) {
    sendWs('typing:stop', { conversationId: state.activeConversationId });
  }
  const targetId = Number(convId);
  state.activeConversationId = targetId;
  document.getElementById('messages-shell')?.classList.add('has-active-chat');

  const convObj = state.conversations.find((c) => c.id === targetId);
  const hadUnread = convObj ? convObj.unreadCount > 0 : false;
  if (convObj) {
    convObj.unreadCount = 0;
  }
  renderConversationListPane();

  const cachedMessages = state.messagesByConv[targetId];
  if (Array.isArray(cachedMessages)) {
    state.activeMessages = cachedMessages;
    renderChatPane();
    if (options.scrollToMessageId) {
      scrollToAndFlashMessage(options.scrollToMessageId);
    }
    if (hadUnread || state.unreadMessages > 0) {
      api.markConversationSeen(targetId).then((seenRes) => {
        if (typeof seenRes?.unreadMessagesCount === 'number') {
          state.unreadMessages = seenRes.unreadMessagesCount;
        }
        if (typeof seenRes?.unreadNotifications === 'number') {
          state.unreadCount = seenRes.unreadNotifications;
        }
        updateUnreadBadgesDom();
      }).catch(() => {});
    }
    if (state.messagesDirty || hadUnread || options.forceRefresh) {
      const prevSig = cachedMessages.map((m) => `${m.id}:${m.status}:${m.isStarred ? 1 : 0}`).join('|');
      api.getConversationMessages(targetId).then((res) => {
        const freshMessages = res.messages || [];
        state.messagesByConv[targetId] = freshMessages;
        if (res.conversation) {
          const idx = state.conversations.findIndex((c) => c.id === res.conversation.id);
          if (idx !== -1) {
            state.conversations[idx] = { ...res.conversation, unreadCount: 0 };
          }
        }
        const nextSig = freshMessages.map((m) => `${m.id}:${m.status}:${m.isStarred ? 1 : 0}`).join('|');
        if (state.activeConversationId === targetId && nextSig !== prevSig) {
          state.activeMessages = freshMessages;
          const scroller = document.getElementById('chat-messages-scroll');
          const conv = state.conversations.find((c) => c.id === targetId);
          if (scroller) {
            scroller.innerHTML = `
              ${
                freshMessages.length
                  ? freshMessages.map((m) => renderMessageRowHtml(m, conv?.participant)).join('')
                  : renderEmptyChatThreadHtml()
              }
              <div id="chat-typing-slot"></div>
            `;
            bindMessageRowEvents(scroller);
            updateChatTypingIndicator();
            scroller.scrollTop = scroller.scrollHeight;
          }
          renderConversationListPane();
        }
      }).catch(() => {});
    }
    return;
  }

  const chatPane = document.getElementById('chat-pane');
  if (chatPane) {
    chatPane.innerHTML = `<div class="loading-state"><span class="spinner"></span><span>Loading conversation...</span></div>`;
  }

  try {
    const res = await api.getConversationMessages(targetId);
    if (res.conversation) {
      const idx = state.conversations.findIndex((c) => c.id === res.conversation.id);
      if (idx !== -1) {
        state.conversations[idx] = { ...res.conversation, unreadCount: 0 };
      } else {
        state.conversations.unshift({ ...res.conversation, unreadCount: 0 });
      }
      if (res.conversation.participant?.isOnline) {
        state.onlineUserIds.add(res.conversation.participant.id);
      }
    }
    state.messagesByConv[targetId] = res.messages || [];
    if (state.activeConversationId === targetId) {
      state.activeMessages = state.messagesByConv[targetId];
      renderConversationListPane();
      renderChatPane();
      if (options.scrollToMessageId) {
        scrollToAndFlashMessage(options.scrollToMessageId);
      }
    }

    // Mark seen immediately and sync unread badges
    const seenRes = await api.markConversationSeen(targetId);
    if (typeof seenRes?.unreadMessagesCount === 'number') {
      state.unreadMessages = seenRes.unreadMessagesCount;
    }
    if (typeof seenRes?.unreadNotifications === 'number') {
      state.unreadCount = seenRes.unreadNotifications;
    }
    updateUnreadBadgesDom();
  } catch (err) {
    if (chatPane && state.activeConversationId === targetId) {
      chatPane.innerHTML = `<div class="alert-banner error" style="margin:16px;">${escapeHtml(err.message)}</div>`;
    }
  }
}

function getPartnerStatusInfo(participant, convId) {
  if (!participant) return { label: '', cls: '' };
  if (state.typingByConv[convId]) {
    return { label: 'Typing...', cls: 'typing' };
  }
  const isOnline = state.onlineUserIds.has(participant.id) || Boolean(participant.isOnline);
  if (isOnline) {
    return { label: 'Active now', cls: 'online' };
  }
  if (participant.lastSeen) {
    return { label: `Last seen ${formatRelativeTime(participant.lastSeen)}`, cls: '' };
  }
  return { label: 'Offline', cls: '' };
}

function updateActiveChatHeaderPresence() {
  const conv = state.conversations.find((c) => c.id === state.activeConversationId);
  if (!conv?.participant) return;
  const statusEl = document.getElementById('chat-partner-status');
  if (statusEl) {
    const info = getPartnerStatusInfo(conv.participant, conv.id);
    statusEl.textContent = info.label;
    statusEl.className = `chat-partner-status ${info.cls}`;
  }
  const avatarWrap = document.getElementById('chat-header-avatar');
  if (avatarWrap) {
    avatarWrap.innerHTML = renderAvatarWithPresence(conv.participant, 'avatar-sm');
  }
}

function renderMessageReceiptHtml(msg) {
  if (!msg.isOwn) return '';
  if (msg.status === 'seen' || msg.isRead) {
    return `<span class="msg-receipt seen" data-receipt-msg="${msg.id}" title="Seen">${icons.checkDouble} Seen</span>`;
  }
  if (msg.status === 'delivered') {
    return `<span class="msg-receipt" data-receipt-msg="${msg.id}" title="Delivered">${icons.checkDouble} Delivered</span>`;
  }
  return `<span class="msg-receipt" data-receipt-msg="${msg.id}" title="Sent">${icons.check} Sent</span>`;
}

function renderEmptyChatThreadHtml() {
  return `
    <div style="margin:auto;text-align:center;color:var(--text-muted);padding:32px 16px;font-size:14px;">
      Say hello to start your private conversation.
    </div>
  `;
}

function renderQuotedReplyHtml(quoted) {
  if (!quoted) return '';
  const authorLabel =
    quoted.senderId === state.user?.id
      ? 'You'
      : `@${quoted.senderUsername || quoted.senderFullName || 'User'}`;
  const snippet = quoted.content ? quoted.content : quoted.imageUrl ? 'Photo' : 'Message';
  return `
    <button type="button" class="msg-quoted-reply" data-scroll-msg="${quoted.id}" title="Jump to tagged message">
      <span class="msg-quoted-author">${escapeHtml(authorLabel)}</span>
      <span class="msg-quoted-text">${escapeHtml(snippet)}</span>
    </button>
  `;
}

function renderMessageRowHtml(m, partner) {
  const safeImg = sanitizeUrl(m.imageUrl);
  const hasQuote = Boolean(m.replyToMessage);
  const imageOnly = Boolean(safeImg && !m.content && !m.isForwarded && !hasQuote);
  return `
    <div class="msg-row ${m.isOwn ? 'own' : 'other'}" data-msg-id="${m.id}">
      <span class="msg-swipe-indicator" aria-hidden="true">${icons.reply}</span>
      <div class="msg-swipe-content">
        ${!m.isOwn && partner ? renderAvatar(partner.avatarUrl, partner.fullName, 'avatar-sm') : ''}
        <div class="msg-bubble-wrap">
          <div class="msg-bubble ${imageOnly ? 'image-only' : ''}">
            ${m.isForwarded ? `<div class="msg-forwarded-tag">${icons.forward} <span>Forwarded</span></div>` : ''}
            ${hasQuote ? renderQuotedReplyHtml(m.replyToMessage) : ''}
            ${
              safeImg
                ? `<img src="${escapeHtml(safeImg)}" alt="Shared photo" class="msg-image" data-lightbox-img="${escapeHtml(safeImg)}" />`
                : ''
            }
            ${
              m.content
                ? `<div style="${safeImg ? 'margin-top:6px;' : ''}white-space:pre-wrap;">${escapeHtml(m.content)}</div>`
                : ''
            }
          </div>
          <div class="msg-meta">
            ${m.isStarred ? `<span class="msg-star-badge" title="Starred">${icons.starFilled}</span>` : ''}
            <span>${escapeHtml(formatMessageTime(m.createdAt))}</span>
            ${renderMessageReceiptHtml(m)}
          </div>
        </div>
        <button type="button" class="msg-more-btn" data-msg-menu="${m.id}" title="Message actions" aria-label="Message actions" aria-expanded="false">
          ${icons.dotsVertical}
        </button>
      </div>
    </div>
  `;
}

function scrollToAndFlashMessage(messageId) {
  const target = document.querySelector(`#chat-messages-scroll [data-msg-id="${messageId}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('highlight-flash');
  void target.offsetWidth;
  target.classList.add('highlight-flash');
  setTimeout(() => {
    target.classList.remove('highlight-flash');
  }, 1400);
}

function renderChatReplyBar(convId) {
  const slot = document.getElementById('chat-reply-bar-slot');
  if (!slot) return;
  const target = state.chatReplyTargetByConv[convId];
  if (!target) {
    slot.innerHTML = '';
    return;
  }
  const conv = state.conversations.find((c) => c.id === convId);
  const authorLabel =
    target.senderId === state.user?.id
      ? 'yourself'
      : `@${conv?.participant?.username || target.senderUsername || 'user'}`;
  const snippet = target.content ? target.content : target.imageUrl ? 'Photo' : 'Message';

  slot.innerHTML = `
    <div class="chat-reply-bar">
      <div class="chat-reply-bar-info">
        <div class="chat-reply-bar-title">Replying to ${escapeHtml(authorLabel)}</div>
        <div class="chat-reply-bar-snippet">${escapeHtml(snippet)}</div>
      </div>
      <button type="button" class="icon-btn" id="chat-cancel-reply-btn" aria-label="Cancel reply" title="Cancel reply">
        ${icons.close}
      </button>
    </div>
  `;

  document.getElementById('chat-cancel-reply-btn')?.addEventListener('click', () => {
    delete state.chatReplyTargetByConv[convId];
    renderChatReplyBar(convId);
  });
}

function setChatReplyTarget(convId, msg) {
  if (!convId || !msg) return;
  state.chatReplyTargetByConv[convId] = msg;
  renderChatReplyBar(convId);
  document.getElementById('chat-message-input')?.focus();
}

function renderChatPane() {
  const chatPane = document.getElementById('chat-pane');
  if (!chatPane) return;

  const conv = state.conversations.find((c) => c.id === state.activeConversationId);
  if (!conv) {
    chatPane.innerHTML = `
      <div style="margin:auto;text-align:center;padding:32px 24px;max-width:340px;">
        <div class="empty-state-icon">${icons.messages}</div>
        <h2 style="font-family:var(--font-display);font-size:18px;margin:0 0 6px;">Your Messages</h2>
        <p style="margin:0 0 18px;color:var(--text-secondary);font-size:14px;">
          Select a conversation or start a new private chat with anyone on Vantage.
        </p>
        <button type="button" class="btn btn-primary btn-sm" id="empty-new-chat-btn">Send Message</button>
      </div>
    `;
    document.getElementById('empty-new-chat-btn')?.addEventListener('click', openNewChatModal);
    return;
  }

  const partner = conv.participant;
  const statusInfo = getPartnerStatusInfo(partner, conv.id);

  chatPane.innerHTML = `
    <header class="chat-header">
      <div class="chat-header-left">
        <button type="button" class="icon-btn chat-back-btn" id="chat-back-btn" aria-label="Back to conversations">
          ${icons.back}
        </button>
        <button type="button" style="display:flex;align-items:center;gap:10px;text-align:left;padding:0;min-width:0;" data-open-profile="${escapeHtml(partner?.username || '')}">
          <span id="chat-header-avatar">${renderAvatarWithPresence(partner, 'avatar-sm')}</span>
          <span style="min-width:0;">
            <span style="display:block;font-weight:700;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${escapeHtml(partner?.fullName || partner?.username || 'User')}
            </span>
            <span class="chat-partner-status ${statusInfo.cls}" id="chat-partner-status">${escapeHtml(statusInfo.label)}</span>
          </span>
        </button>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-open-profile="${escapeHtml(partner?.username || '')}">View Profile</button>
    </header>

    <div class="chat-messages" id="chat-messages-scroll">
      ${
        state.activeMessages.length
          ? state.activeMessages.map((m) => renderMessageRowHtml(m, partner)).join('')
          : renderEmptyChatThreadHtml()
      }
      <div id="chat-typing-slot"></div>
    </div>

    <div id="chat-reply-bar-slot"></div>

    <div id="chat-attachment-bar" class="chat-attachment-preview" style="display:none;">
      <img id="chat-attachment-img" class="chat-attachment-thumb" alt="Selected attachment" />
      <span id="chat-attachment-name" style="font-size:13px;color:var(--text-secondary);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></span>
      <button type="button" class="btn btn-ghost btn-sm" id="chat-attachment-remove">Remove</button>
    </div>

    <form class="chat-composer" id="chat-composer-form">
      <input type="file" id="chat-image-input" accept="image/jpeg,image/png,image/webp,image/gif" hidden />
      <button type="button" class="icon-btn" id="chat-attach-btn" title="Attach image" aria-label="Attach image">
        ${icons.image}
      </button>
      <button type="button" class="icon-btn ${state.emojiPickerOpen ? 'active' : ''}" id="chat-emoji-btn" title="Insert emoji" aria-label="Insert emoji" aria-pressed="${state.emojiPickerOpen ? 'true' : 'false'}">
        ${icons.smile}
      </button>
      <div id="chat-emoji-popover" class="emoji-picker-popover" style="display:${state.emojiPickerOpen ? 'grid' : 'none'};">
        ${COMMON_EMOJIS.map((em) => `<button type="button" class="emoji-btn" data-emoji="${em}">${em}</button>`).join('')}
      </div>
      <input
        type="text"
        id="chat-message-input"
        class="chat-input"
        placeholder="Message @${escapeHtml(partner?.username || '')}..."
        maxlength="2000"
        autocomplete="off"
      />
      <button type="submit" class="btn btn-primary btn-sm" id="chat-send-btn" disabled aria-label="Send message">
        ${icons.send}
      </button>
    </form>
  `;

  bindUserInteractionButtons(chatPane);
  bindChatPaneEvents(conv);
  renderChatReplyBar(conv.id);
  updateChatTypingIndicator();

  const scroller = document.getElementById('chat-messages-scroll');
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

function updateChatTypingIndicator() {
  const slot = document.getElementById('chat-typing-slot');
  if (!slot) return;
  const isTyping = Boolean(state.typingByConv[state.activeConversationId]);
  if (isTyping) {
    slot.innerHTML = `
      <div class="typing-bubble" aria-label="Typing">
        <span class="typing-dot"></span>
        <span class="typing-dot"></span>
        <span class="typing-dot"></span>
      </div>
    `;
    const scroller = document.getElementById('chat-messages-scroll');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  } else {
    slot.innerHTML = '';
  }
}

function appendOrUpdateMessageInChat(msg) {
  const scroller = document.getElementById('chat-messages-scroll');
  const slot = document.getElementById('chat-typing-slot');
  if (!scroller) return;

  const emptyDiv = scroller.querySelector('div:not([data-msg-id]):not(#chat-typing-slot)');
  if (emptyDiv && state.activeMessages.length <= 1) {
    emptyDiv.remove();
  }

  const conv = state.conversations.find((c) => c.id === state.activeConversationId);
  const html = renderMessageRowHtml(msg, conv?.participant);
  if (slot) {
    slot.insertAdjacentHTML('beforebegin', html);
  } else {
    scroller.insertAdjacentHTML('beforeend', html);
  }
  const rowEl = scroller.querySelector(`[data-msg-id="${msg.id}"]`);
  if (rowEl) {
    bindMessageRowEvents(rowEl);
  }
  scroller.scrollTop = scroller.scrollHeight;
}

async function copyTextSafe(text) {
  if (!text) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast('Copied to clipboard.');
  } catch {
    showToast('Could not copy message.', 'error');
  }
}

async function handleToggleStarMessage(msg) {
  try {
    const res = await api.toggleStarMessage(msg.id);
    const nextStarred = Boolean(res.isStarred);
    msg.isStarred = nextStarred;

    const convList = state.messagesByConv[msg.conversationId];
    if (Array.isArray(convList)) {
      const cached = convList.find((m) => m.id === msg.id);
      if (cached) cached.isStarred = nextStarred;
    }

    const row = document.querySelector(`[data-msg-id="${msg.id}"]`);
    const metaEl = row?.querySelector('.msg-meta');
    if (metaEl) {
      const existingBadge = metaEl.querySelector('.msg-star-badge');
      if (nextStarred && !existingBadge) {
        metaEl.insertAdjacentHTML(
          'afterbegin',
          `<span class="msg-star-badge" title="Starred">${icons.starFilled}</span>`
        );
      } else if (!nextStarred && existingBadge) {
        existingBadge.remove();
      }
    }
    showToast(nextStarred ? 'Message starred.' : 'Removed from starred.');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleDeleteChatMessage(msg) {
  try {
    const res = await api.deleteMessage(msg.id);
    const convId = msg.conversationId;
    state.activeMessages = state.activeMessages.filter((m) => m.id !== msg.id);
    if (Array.isArray(state.messagesByConv[convId])) {
      state.messagesByConv[convId] = state.messagesByConv[convId].filter((m) => m.id !== msg.id);
    }
    const conv = state.conversations.find((c) => c.id === convId);
    if (conv && res.lastMessage !== undefined) {
      conv.lastMessage = res.lastMessage;
      renderConversationListPane();
    }
    document.querySelector(`[data-msg-id="${msg.id}"]`)?.remove();
    if (!state.activeMessages.length) {
      const scroller = document.getElementById('chat-messages-scroll');
      if (scroller) scroller.innerHTML = renderEmptyChatThreadHtml();
    }
    showToast('Message deleted.');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openMessageContextMenu(msg, anchor) {
  closeMessageContextMenu();
  if (!msg) return;

  const backdrop = document.createElement('div');
  backdrop.className = 'msg-context-backdrop';

  const menu = document.createElement('div');
  menu.className = 'msg-context-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `
    <button type="button" class="msg-context-item" data-msg-act="reply">
      ${icons.reply}
      <span>Reply</span>
    </button>
    <button type="button" class="msg-context-item" data-msg-act="forward">
      ${icons.forward}
      <span>Forward</span>
    </button>
    <button type="button" class="msg-context-item" data-msg-act="star">
      ${msg.isStarred ? icons.starFilled : icons.star}
      <span>${msg.isStarred ? 'Unstar message' : 'Star message'}</span>
    </button>
    ${
      msg.content
        ? `
      <button type="button" class="msg-context-item" data-msg-act="copy">
        ${icons.copy}
        <span>Copy text</span>
      </button>
    `
        : ''
    }
    ${
      msg.isOwn
        ? `
      <button type="button" class="msg-context-item danger" data-msg-act="delete">
        ${icons.trash}
        <span>Delete</span>
      </button>
    `
        : ''
    }
  `;

  document.body.appendChild(backdrop);
  document.body.appendChild(menu);

  let triggerBtn = null;
  let anchorX = window.innerWidth / 2;
  let anchorY = window.innerHeight / 2;

  if (anchor instanceof Element) {
    triggerBtn = anchor;
    triggerBtn.setAttribute('aria-expanded', 'true');
    const rect = anchor.getBoundingClientRect();
    anchorX = rect.left;
    anchorY = rect.bottom + 6;
  } else if (anchor && typeof anchor.x === 'number' && typeof anchor.y === 'number') {
    anchorX = anchor.x;
    anchorY = anchor.y;
  }

  const menuRect = menu.getBoundingClientRect();
  const margin = 12;
  let left = anchorX;
  if (left + menuRect.width > window.innerWidth - margin) {
    left = window.innerWidth - menuRect.width - margin;
  }
  if (left < margin) left = margin;

  let top = anchorY;
  if (top + menuRect.height > window.innerHeight - margin) {
    top = Math.max(margin, anchorY - menuRect.height - 16);
  }
  if (top < margin) top = margin;

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const escHandler = (e) => {
    if (e.key === 'Escape') closeMessageContextMenu();
  };
  document.addEventListener('keydown', escHandler);

  activeMsgMenuCloseFn = () => {
    document.removeEventListener('keydown', escHandler);
    if (triggerBtn) triggerBtn.setAttribute('aria-expanded', 'false');
    backdrop.remove();
    menu.remove();
  };

  backdrop.addEventListener('click', closeMessageContextMenu);

  menu.querySelector('[data-msg-act="reply"]')?.addEventListener('click', () => {
    closeMessageContextMenu();
    setChatReplyTarget(state.activeConversationId, msg);
  });
  menu.querySelector('[data-msg-act="forward"]')?.addEventListener('click', () => {
    closeMessageContextMenu();
    openForwardMessageModal(msg);
  });
  menu.querySelector('[data-msg-act="star"]')?.addEventListener('click', () => {
    closeMessageContextMenu();
    handleToggleStarMessage(msg);
  });
  menu.querySelector('[data-msg-act="copy"]')?.addEventListener('click', () => {
    closeMessageContextMenu();
    copyTextSafe(msg.content);
  });
  menu.querySelector('[data-msg-act="delete"]')?.addEventListener('click', () => {
    closeMessageContextMenu();
    handleDeleteChatMessage(msg);
  });
}

function bindMessageRowEvents(scope) {
  const rows = scope.matches?.('[data-msg-id]')
    ? [scope]
    : Array.from(scope.querySelectorAll('[data-msg-id]'));

  rows.forEach((row) => {
    if (row.dataset.msgBound === '1') return;
    row.dataset.msgBound = '1';

    const msgId = Number(row.getAttribute('data-msg-id'));
    const getMsg = () => state.activeMessages.find((m) => m.id === msgId);

    // Menu trigger button (3-dot)
    row.querySelector('[data-msg-menu]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.currentTarget;
      const msg = getMsg();
      if (msg) openMessageContextMenu(msg, btn);
    });

    // Clickable quoted reply -> jump & flash target message
    row.querySelector('[data-scroll-msg]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetId = Number(e.currentTarget.getAttribute('data-scroll-msg'));
      scrollToAndFlashMessage(targetId);
    });

    // Right-click desktop shortcut
    row.addEventListener('contextmenu', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      const msg = getMsg();
      if (msg) openMessageContextMenu(msg, { x: e.clientX, y: e.clientY });
    });

    // Touch swipe-right to tag/reply + long-press hold to open actions
    const swipeContent = row.querySelector('.msg-swipe-content');
    const swipeIndicator = row.querySelector('.msg-swipe-indicator');

    let startX = 0;
    let startY = 0;
    let currentDx = 0;
    let swipeLocked = false;
    let touchRejected = false;
    let holdTimer = null;
    let holdTriggered = false;

    const clearHold = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    };

    row.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1) return;
        const touch = e.touches[0];
        startX = touch.clientX;
        startY = touch.clientY;
        currentDx = 0;
        swipeLocked = false;
        touchRejected = false;
        holdTriggered = false;

        if (!e.target.closest('button')) {
          holdTimer = setTimeout(() => {
            holdTriggered = true;
            const msg = getMsg();
            if (msg) openMessageContextMenu(msg, { x: startX, y: startY });
          }, 460);
        }
      },
      { passive: true }
    );

    row.addEventListener(
      'touchmove',
      (e) => {
        if (touchRejected || holdTriggered || e.touches.length !== 1) return;
        const touch = e.touches[0];
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;

        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
          clearHold();
        }

        if (!swipeLocked) {
          if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
            touchRejected = true;
            return;
          }
          if (dx > 12 && Math.abs(dx) > Math.abs(dy) * 1.2) {
            swipeLocked = true;
          } else {
            return;
          }
        }

        if (dx > 0) {
          currentDx = dx;
          const offset = Math.min(dx * 0.62, 68);
          if (swipeContent) {
            swipeContent.style.transition = 'none';
            swipeContent.style.transform = `translateX(${offset}px)`;
          }
          if (swipeIndicator) {
            swipeIndicator.style.opacity = String(Math.min(1, dx / 48));
            swipeIndicator.classList.toggle('ready', dx >= 48);
          }
        }
      },
      { passive: true }
    );

    const finishTouch = () => {
      clearHold();
      if (swipeContent) {
        swipeContent.style.transition = '';
        swipeContent.style.transform = '';
      }
      if (swipeIndicator) {
        swipeIndicator.style.opacity = '0';
        swipeIndicator.classList.remove('ready');
      }
      if (swipeLocked && currentDx >= 48) {
        const msg = getMsg();
        if (msg) setChatReplyTarget(state.activeConversationId, msg);
      }
      swipeLocked = false;
      currentDx = 0;
    };

    row.addEventListener('touchend', finishTouch, { passive: true });
    row.addEventListener('touchcancel', finishTouch, { passive: true });
  });

  scope.querySelectorAll('[data-lightbox-img]').forEach((img) => {
    if (img.dataset.lbBound === '1') return;
    img.dataset.lbBound = '1';
    img.addEventListener('click', () => {
      const src = img.getAttribute('data-lightbox-img');
      if (!src) return;
      openModal({
        title: 'Shared Photo',
        wide: true,
        bodyHtml: `<div style="display:flex;justify-content:center;background:#09090b;border-radius:8px;overflow:hidden;"><img src="${escapeHtml(src)}" alt="Shared chat photo" style="max-width:100%;max-height:76vh;object-fit:contain;" /></div>`,
      });
    });
  });
}

function bindChatPaneEvents(conv) {
  const scroller = document.getElementById('chat-messages-scroll');
  if (scroller) {
    bindMessageRowEvents(scroller);
  }

  document.getElementById('chat-back-btn')?.addEventListener('click', () => {
    closeMessageContextMenu();
    if (state.activeConversationId) {
      sendWs('typing:stop', { conversationId: state.activeConversationId });
    }
    state.activeConversationId = null;
    document.getElementById('messages-shell')?.classList.remove('has-active-chat');
    renderConversationListPane();
  });

  const input = document.getElementById('chat-message-input');
  const sendBtn = document.getElementById('chat-send-btn');
  const fileInput = document.getElementById('chat-image-input');
  const attachBtn = document.getElementById('chat-attach-btn');
  const attachBar = document.getElementById('chat-attachment-bar');
  const attachImg = document.getElementById('chat-attachment-img');
  const attachName = document.getElementById('chat-attachment-name');
  const attachRemove = document.getElementById('chat-attachment-remove');
  const emojiBtn = document.getElementById('chat-emoji-btn');
  const emojiPopover = document.getElementById('chat-emoji-popover');

  let selectedImageFile = null;
  let selectedPreviewUrl = null;

  function syncSendState() {
    if (!sendBtn || !input) return;
    sendBtn.disabled = !input.value.trim() && !selectedImageFile;
  }

  function clearSelectedImage() {
    selectedImageFile = null;
    if (selectedPreviewUrl) {
      URL.revokeObjectURL(selectedPreviewUrl);
      selectedPreviewUrl = null;
    }
    if (fileInput) fileInput.value = '';
    if (attachBar) attachBar.style.display = 'none';
    syncSendState();
  }

  attachBtn?.addEventListener('click', () => fileInput?.click());
  attachRemove?.addEventListener('click', clearSelectedImage);

  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowed.includes(file.type)) {
      showToast('Please select a JPEG, PNG, WebP, or GIF image.', 'error');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast('Image must be 5 MB or smaller.', 'error');
      return;
    }
    selectedImageFile = file;
    if (selectedPreviewUrl) URL.revokeObjectURL(selectedPreviewUrl);
    selectedPreviewUrl = URL.createObjectURL(file);
    if (attachImg) attachImg.src = selectedPreviewUrl;
    if (attachName) attachName.textContent = file.name;
    if (attachBar) attachBar.style.display = 'flex';
    syncSendState();
  });

  // Keep emoji panel state in one place; closing it never steals input focus.
  function setEmojiPickerOpen(open) {
    state.emojiPickerOpen = Boolean(open);
    if (emojiPopover) emojiPopover.style.display = state.emojiPickerOpen ? 'grid' : 'none';
    if (emojiBtn) {
      emojiBtn.classList.toggle('active', state.emojiPickerOpen);
      emojiBtn.setAttribute('aria-pressed', state.emojiPickerOpen ? 'true' : 'false');
    }
  }

  emojiBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setEmojiPickerOpen(!state.emojiPickerOpen);
  });

  // A deliberate tap in the composer means the user is done choosing emojis.
  // Use click (not focus) so the picker stays open while inserting several emojis.
  input?.addEventListener('click', () => {
    if (state.emojiPickerOpen) setEmojiPickerOpen(false);
  });

  // Preserve the focused text field when the send control is tapped on mobile.
  sendBtn?.addEventListener('pointerdown', (e) => {
    if (input && document.activeElement === input) e.preventDefault();
  });

  emojiPopover?.querySelectorAll('[data-emoji]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const emoji = btn.getAttribute('data-emoji') || '';
      if (!input) return;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
      const pos = start + emoji.length;
      input.focus();
      input.setSelectionRange(pos, pos);
      syncSendState();
    });
  });

  input?.addEventListener('input', () => {
    syncSendState();
    const now = Date.now();
    if (now - lastTypingEmitAt > 1600) {
      sendWs('typing:start', { conversationId: conv.id });
      lastTypingEmitAt = now;
    }
    clearTimeout(chatTypingStopTimer);
    chatTypingStopTimer = setTimeout(() => {
      sendWs('typing:stop', { conversationId: conv.id });
    }, 2000);
  });

  document.getElementById('chat-composer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const keepKeyboardOpen = Boolean(input && document.activeElement === input);
    const content = input?.value.trim() || '';
    if (!content && !selectedImageFile) return;

    // Sending closes the emoji panel but keeps the composer ready for the next message.
    setEmojiPickerOpen(false);
    if (keepKeyboardOpen && input) input.focus({ preventScroll: true });
    sendBtn.disabled = true;
    clearTimeout(chatTypingStopTimer);
    sendWs('typing:stop', { conversationId: conv.id });

    const replyTarget = state.chatReplyTargetByConv[conv.id];
    const imageFile = selectedImageFile;
    const optimisticId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const optimisticMessage = {
      id: optimisticId,
      conversationId: conv.id,
      senderId: state.user?.id,
      receiverId: conv.participant?.id,
      content,
      imageUrl: imageFile ? URL.createObjectURL(imageFile) : null,
      createdAt: new Date().toISOString(),
      status: 'sent',
      isRead: false,
      isOwn: true,
      isForwarded: false,
      isStarred: false,
      replyToMessage: replyTarget || null,
    };
    const fd = new FormData();
    if (content) fd.append('content', content);
    if (imageFile) fd.append('image', imageFile);
    if (replyTarget?.id) fd.append('replyToMessageId', String(replyTarget.id));

    // Render immediately; the network request reconciles this optimistic row later.
    if (!Array.isArray(state.messagesByConv[conv.id])) state.messagesByConv[conv.id] = [];
    state.messagesByConv[conv.id].push(optimisticMessage);
    state.activeMessages.push(optimisticMessage);
    appendOrUpdateMessageInChat(optimisticMessage);
    if (input) {
      input.value = '';
      if (keepKeyboardOpen) input.focus({ preventScroll: true });
    }
    clearSelectedImage();
    if (replyTarget) {
      delete state.chatReplyTargetByConv[conv.id];
      renderChatReplyBar(conv.id);
    }
    syncSendState();

    try {
      const res = await api.sendMessage(conv.id, fd);
      const sent = res.message;
      if (sent) {
        state.messagesByConv[conv.id] = (state.messagesByConv[conv.id] || []).filter((m) => m.id !== optimisticId && m.id !== sent.id);
        state.activeMessages = state.activeMessages.filter((m) => m.id !== optimisticId && m.id !== sent.id);
        if (!state.messagesByConv[conv.id].some((m) => m.id === sent.id)) state.messagesByConv[conv.id].push(sent);
        if (state.activeConversationId === conv.id && !state.activeMessages.some((m) => m.id === sent.id)) state.activeMessages.push(sent);
        document.querySelector(`[data-msg-id="${optimisticId}"]`)?.remove();
        if (state.activeConversationId === conv.id && !document.querySelector(`[data-msg-id="${sent.id}"]`)) appendOrUpdateMessageInChat(sent);
        if (optimisticMessage.imageUrl) URL.revokeObjectURL(optimisticMessage.imageUrl);

        const convItem = state.conversations.find((c) => c.id === conv.id);
        if (convItem) {
          convItem.lastMessage = sent;
          convItem.updatedAt = sent.createdAt;
          const idx = state.conversations.indexOf(convItem);
          if (idx > 0) { state.conversations.splice(idx, 1); state.conversations.unshift(convItem); }
          renderConversationListPane();
        }
      }
    } catch (err) {
      state.messagesByConv[conv.id] = (state.messagesByConv[conv.id] || []).filter((m) => m.id !== optimisticId);
      state.activeMessages = state.activeMessages.filter((m) => m.id !== optimisticId);
      document.querySelector(`[data-msg-id="${optimisticId}"]`)?.remove();
      if (optimisticMessage.imageUrl) URL.revokeObjectURL(optimisticMessage.imageUrl);
      showToast(err.message, 'error');
      if (input && !input.value) input.value = content;
      if (imageFile && !selectedImageFile) {
        selectedImageFile = imageFile;
        syncSendState();
      }
    } finally {
      syncSendState();
    }
  });
}

function openForwardMessageModal(msg) {
  const snippet = msg.content ? msg.content : msg.imageUrl ? 'Photo message' : 'Message';
  openModal({
    title: 'Forward Message',
    bodyHtml: `
      <div>
        <div style="padding:10px 12px;border-radius:8px;background-color:var(--bg-canvas);border:1px solid var(--border-hairline);margin-bottom:14px;">
          <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:2px;">Message preview</div>
          <div style="font-size:13.5px;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
            ${escapeHtml(snippet)}
          </div>
        </div>
        <div class="search-box" style="margin-bottom:12px;">
          <span class="search-box-icon">${icons.search}</span>
          <input type="search" id="forward-search-input" class="search-input" placeholder="Search people to forward to..." autocomplete="off" />
        </div>
        <div id="forward-targets-list" style="max-height:300px;overflow-y:auto;">
          <div class="loading-state"><span class="spinner"></span><span>Loading recipients...</span></div>
        </div>
      </div>
    `,
    onMount: () => {
      const searchInput = document.getElementById('forward-search-input');
      const listEl = document.getElementById('forward-targets-list');
      let timer = null;

      async function loadTargets(q) {
        try {
          const res = await api.searchUsers(q);
          const users = (res.users || []).filter((u) => u.id !== state.user?.id);
          if (!users.length) {
            listEl.innerHTML = `<p style="text-align:center;color:var(--text-muted);padding:20px 0;">No users found.</p>`;
            return;
          }
          listEl.innerHTML = users
            .map(
              (u) => `
            <div class="user-row" style="padding:10px 6px;border-bottom:1px solid var(--border-hairline);">
              <div class="user-row-info">
                ${renderAvatarWithPresence(u, 'avatar-sm')}
                <div class="user-row-text">
                  <span class="user-row-name">${escapeHtml(u.fullName)}</span>
                  <span class="user-row-sub">@${escapeHtml(u.username)}</span>
                </div>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-forward-user="${u.id}" data-forward-username="${escapeHtml(u.username)}">
                Send
              </button>
            </div>
          `
            )
            .join('');

          listEl.querySelectorAll('[data-forward-user]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const targetUserId = Number(btn.getAttribute('data-forward-user'));
              const targetUsername = btn.getAttribute('data-forward-username');
              btn.disabled = true;
              btn.textContent = 'Sending...';
              try {
                const fwdRes = await api.forwardMessage(msg.id, { targetUserId });
                if (fwdRes.conversation) {
                  const idx = state.conversations.findIndex((c) => c.id === fwdRes.conversation.id);
                  if (idx !== -1) {
                    state.conversations.splice(idx, 1);
                  }
                  state.conversations.unshift(fwdRes.conversation);
                }
                if (fwdRes.message && Array.isArray(state.messagesByConv[fwdRes.message.conversationId])) {
                  const targetArr = state.messagesByConv[fwdRes.message.conversationId];
                  if (!targetArr.some((m) => m.id === fwdRes.message.id)) {
                    targetArr.push(fwdRes.message);
                  }
                }
                if (fwdRes.message && state.activeConversationId === fwdRes.message.conversationId) {
                  if (!state.activeMessages.some((m) => m.id === fwdRes.message.id)) {
                    state.activeMessages.push(fwdRes.message);
                  }
                  if (!document.querySelector(`[data-msg-id="${fwdRes.message.id}"]`)) {
                    appendOrUpdateMessageInChat(fwdRes.message);
                  }
                }
                renderConversationListPane();
                closeModal();
                showToast(`Forwarded to @${targetUsername}.`, 'success');
              } catch (err) {
                btn.disabled = false;
                btn.textContent = 'Send';
                showToast(err.message, 'error');
              }
            });
          });
        } catch (err) {
          listEl.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
        }
      }

      loadTargets('');
      searchInput?.addEventListener('input', (e) => {
        clearTimeout(timer);
        timer = setTimeout(() => loadTargets(e.target.value), 180);
      });
    },
  });
}

async function openStarredMessagesModal() {
  openModal({
    title: 'Starred Messages',
    bodyHtml: `<div class="loading-state"><span class="spinner"></span><span>Loading starred messages...</span></div>`,
  });

  try {
    const res = await api.getStarredMessages();
    const items = res.messages || [];

    openModal({
      title: `Starred Messages (${items.length})`,
      bodyHtml: items.length
        ? `
        <div style="display:flex;flex-direction:column;gap:10px;max-height:60dvh;overflow-y:auto;">
          ${items
            .map((m) => {
              const safeImg = sanitizeUrl(m.imageUrl);
              return `
              <div class="panel-card" style="padding:12px 14px;margin-bottom:0;" data-starred-item="${m.id}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                  <div style="display:flex;align-items:center;gap:8px;min-width:0;">
                    ${renderAvatar(m.senderAvatarUrl, m.senderFullName, 'avatar-sm')}
                    <span style="font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                      ${m.senderId === state.user?.id ? 'You' : `@${escapeHtml(m.senderUsername)}`}
                    </span>
                    <span style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(formatMessageTime(m.createdAt))}</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                    <button type="button" class="btn btn-secondary btn-sm" data-jump-starred-conv="${m.conversationId}" data-jump-starred-msg="${m.id}">
                      View
                    </button>
                    <button type="button" class="icon-btn" data-unstar-modal-msg="${m.id}" data-unstar-conv="${m.conversationId}" title="Remove star" aria-label="Remove star" style="color:#eab308;">
                      ${icons.starFilled}
                    </button>
                  </div>
                </div>
                ${
                  safeImg
                    ? `<img src="${escapeHtml(safeImg)}" alt="Starred photo" style="max-height:120px;border-radius:8px;margin-bottom:6px;object-fit:cover;" />`
                    : ''
                }
                ${
                  m.content
                    ? `<div style="font-size:13.5px;color:var(--text-primary);white-space:pre-wrap;word-break:break-word;">${escapeHtml(m.content)}</div>`
                    : ''
                }
              </div>
            `;
            })
            .join('')}
        </div>
      `
        : `
        <div style="text-align:center;padding:36px 16px;">
          <div class="empty-state-icon">${icons.star}</div>
          <h3 style="margin:0 0 6px;font-family:var(--font-display);font-size:16px;">No starred messages</h3>
          <p style="margin:0;color:var(--text-secondary);font-size:13.5px;">
            Tap the options menu or hold any chat message to star important moments.
          </p>
        </div>
      `,
      onMount: (bodyEl) => {
        bodyEl.querySelectorAll('[data-jump-starred-conv]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const convId = Number(btn.getAttribute('data-jump-starred-conv'));
            const msgId = Number(btn.getAttribute('data-jump-starred-msg'));
            closeModal();
            await selectConversation(convId, { scrollToMessageId: msgId });
          });
        });

        bodyEl.querySelectorAll('[data-unstar-modal-msg]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const msgId = Number(btn.getAttribute('data-unstar-modal-msg'));
            const convId = Number(btn.getAttribute('data-unstar-conv'));
            await handleToggleStarMessage({ id: msgId, conversationId: convId });
            bodyEl.querySelector(`[data-starred-item="${msgId}"]`)?.remove();
            const remaining = bodyEl.querySelectorAll('[data-starred-item]').length;
            const titleEl = document.querySelector('.modal-title');
            if (titleEl) titleEl.textContent = `Starred Messages (${remaining})`;
            if (remaining === 0) {
              openStarredMessagesModal();
            }
          });
        });
      },
    });
  } catch (err) {
    openModal({
      title: 'Starred Messages',
      bodyHtml: `<div class="alert-banner error">${escapeHtml(err.message)}</div>`,
    });
  }
}

function openNewChatModal() {
  openModal({
    title: 'New Message',
    bodyHtml: `
      <div>
        <div class="search-box" style="margin-bottom:14px;">
          <span class="search-box-icon">${icons.search}</span>
          <input type="search" id="new-chat-search-input" class="search-input" placeholder="Search users by name or username..." autocomplete="off" />
        </div>
        <div id="new-chat-results" style="max-height:320px;overflow-y:auto;">
          <div class="loading-state"><span class="spinner"></span><span>Loading users...</span></div>
        </div>
      </div>
    `,
    onMount: () => {
      const searchInput = document.getElementById('new-chat-search-input');
      const resultsEl = document.getElementById('new-chat-results');
      let timer = null;

      async function loadUsers(q) {
        try {
          const res = await api.searchUsers(q);
          const users = (res.users || []).filter((u) => u.id !== state.user?.id);
          if (!users.length) {
            resultsEl.innerHTML = `<p style="text-align:center;color:var(--text-muted);padding:20px 0;">No users found.</p>`;
            return;
          }
          resultsEl.innerHTML = users
            .map(
              (u) => `
            <button type="button" class="user-row" data-start-dm-user="${u.id}" style="width:100%;padding:10px 6px;border-bottom:1px solid var(--border-hairline);">
              <span class="user-row-info">
                ${renderAvatarWithPresence(u, 'avatar-sm')}
                <span class="user-row-text">
                  <span class="user-row-name">${escapeHtml(u.fullName)}</span>
                  <span class="user-row-sub">@${escapeHtml(u.username)}</span>
                </span>
              </span>
              <span class="btn btn-primary btn-sm">Chat</span>
            </button>
          `
            )
            .join('');

          resultsEl.querySelectorAll('[data-start-dm-user]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const targetUserId = Number(btn.getAttribute('data-start-dm-user'));
              try {
                const convRes = await api.openConversation(targetUserId);
                if (convRes.conversation) {
                  const idx = state.conversations.findIndex((c) => c.id === convRes.conversation.id);
                  if (idx === -1) {
                    state.conversations.unshift(convRes.conversation);
                  }
                }
                closeModal();
                await navigateTo('messages', convRes.conversation.id);
              } catch (err) {
                showToast(err.message, 'error');
              }
            });
          });
        } catch (err) {
          resultsEl.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
        }
      }

      loadUsers('');
      searchInput?.addEventListener('input', (e) => {
        clearTimeout(timer);
        timer = setTimeout(() => loadUsers(e.target.value), 180);
      });
    },
  });
}

// ==================== Notifications ====================
function renderNotificationsView() {
  const root = document.getElementById('view-root');
  if (!root) return;

  const filters = [
    { key: 'all', label: 'All', count: 0 },
    { key: 'mentions', label: 'Mentions', count: state.unreadMentions },
    { key: 'messages', label: 'Messages', count: state.unreadMessagesNotifs },
    { key: 'activity', label: 'Activity', count: 0 },
  ];

  root.innerHTML = `
    <div class="narrow-container">
      <div class="feed-header">
        <h1 class="page-title">Notifications</h1>
        ${
          state.unreadCount > 0
            ? `<button type="button" class="btn btn-secondary btn-sm" id="mark-all-read-btn">${icons.check} Mark all as read</button>`
            : ''
        }
      </div>

      <div class="notif-filter-tabs" role="tablist" aria-label="Notification filter">
        ${filters
          .map(
            (f) => `
          <button type="button" class="notif-filter-tab ${state.notifFilter === f.key ? 'active' : ''}" data-notif-filter="${f.key}" role="tab" aria-selected="${state.notifFilter === f.key}">
            <span>${f.label}</span>
            ${f.count > 0 ? `<span class="notif-tab-count">${f.count > 99 ? '99+' : f.count}</span>` : ''}
          </button>
        `
          )
          .join('')}
      </div>

      <div class="panel-card" style="padding:0;overflow:hidden;">
        ${
          state.notifications.length
            ? `
          <div class="notif-list">
            ${state.notifications
              .map(
                (n) => `
              <button
                type="button"
                class="notif-item ${n.isRead ? '' : 'unread'}"
                data-notif-id="${n.id}"
                data-notif-type="${escapeHtml(n.type)}"
                data-notif-actor="${escapeHtml(n.actorUsername)}"
                data-notif-post="${n.postId || ''}"
                data-notif-comment="${n.commentId || ''}"
                data-notif-conv="${n.conversationId || ''}"
              >
                ${renderAvatar(n.actorAvatarUrl, n.actorFullName, 'avatar-md')}
                <div class="notif-body">
                  <p class="notif-message">${escapeHtml(n.message)}</p>
                  <div class="notif-time">@${escapeHtml(n.actorUsername)} · ${escapeHtml(formatRelativeTime(n.createdAt))}</div>
                </div>
                ${
                  n.postImageUrl && sanitizeUrl(n.postImageUrl)
                    ? `<img class="notif-thumb" src="${escapeHtml(sanitizeUrl(n.postImageUrl))}" alt="Post thumbnail" referrerpolicy="no-referrer" />`
                    : n.type === 'message'
                      ? `<span style="color:var(--accent-primary);flex-shrink:0;">${icons.messages}</span>`
                      : ''
                }
              </button>
            `
              )
              .join('')}
          </div>
        `
            : `
          <div style="padding:48px 20px;text-align:center;">
            <div class="empty-state-icon">${icons.bell}</div>
            <h3 style="margin:0 0 6px;font-family:var(--font-display);">You're all caught up</h3>
            <p style="margin:0;color:var(--text-secondary);font-size:14px;">
              ${
                state.notifFilter === 'mentions'
                  ? 'Comment @mentions from other creators will appear here.'
                  : state.notifFilter === 'messages'
                    ? 'Private message notifications will appear here.'
                    : 'Likes, comments, mentions, messages, and followers will appear here.'
              }
            </p>
          </div>
        `
        }
      </div>
    </div>
  `;

  root.querySelectorAll('[data-notif-filter]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const next = tab.getAttribute('data-notif-filter');
      if (next && next !== state.notifFilter) {
        state.notifFilter = next;
        state.notificationsDirty = true;
        loadNotificationsData({ silent: state.notificationsLoaded });
      }
    });
  });

  document.getElementById('mark-all-read-btn')?.addEventListener('click', async () => {
    try {
      const res = await api.markAllNotificationsRead(state.notifFilter);
      state.notifications.forEach((n) => (n.isRead = true));
      state.unreadCount = typeof res.unreadCount === 'number' ? res.unreadCount : 0;
      if (state.notifFilter === 'all' || state.notifFilter === 'mentions') {
        state.unreadMentions = 0;
      }
      if (state.notifFilter === 'all' || state.notifFilter === 'messages') {
        state.unreadMessagesNotifs = 0;
      }
      state.notificationsDirty = false;
      updateUnreadBadgesDom();
      renderNotificationsView();
      showToast('Notifications marked as read.');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  root.querySelectorAll('[data-notif-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.getAttribute('data-notif-id'));
      const type = btn.getAttribute('data-notif-type');
      const actor = btn.getAttribute('data-notif-actor');
      const postId = Number(btn.getAttribute('data-notif-post'));
      const commentId = Number(btn.getAttribute('data-notif-comment'));
      const convId = Number(btn.getAttribute('data-notif-conv'));

      const notifItem = state.notifications.find((n) => n.id === id);
      const wasUnread = notifItem && !notifItem.isRead;
      if (wasUnread) {
        notifItem.isRead = true;
        btn.classList.remove('unread');
        if (type === 'mention' && state.unreadMentions > 0) {
          state.unreadMentions -= 1;
        }
        if (type === 'message' && state.unreadMessagesNotifs > 0) {
          state.unreadMessagesNotifs -= 1;
        }
      }

      try {
        const res = await api.markNotificationRead(id);
        state.unreadCount = res.unreadCount;
        updateUnreadBadgesDom();
      } catch {
        // ignore
      }

      if (type === 'message' && convId) {
        navigateTo('messages', convId);
      } else if (type === 'follow') {
        navigateTo('profile', actor);
      } else if (postId) {
        openPostDetailModal(postId, commentId || null);
      } else {
        navigateTo('profile', actor);
      }
    });
  });
}

// ==================== Profile View ====================
function updateProfilePresenceDom() {
  const p = state.profileData;
  if (!p || p.isOwnProfile) return;
  const el = document.getElementById('profile-presence-text');
  if (!el) return;
  const isOnline = state.onlineUserIds.has(p.id) || Boolean(p.isOnline);
  el.textContent = isOnline
    ? 'Active now'
    : p.lastSeen
      ? `Last seen ${formatRelativeTime(p.lastSeen)}`
      : 'Offline';
  el.className = `chat-partner-status ${isOnline ? 'online' : ''}`;
}

function renderProfileView() {
  const root = document.getElementById('view-root');
  if (!root || !state.profileData) return;

  const p = state.profileData;
  const isOnline = state.onlineUserIds.has(p.id) || Boolean(p.isOnline);
  const postsHtml = state.profilePosts.length
    ? `
    <div class="photo-grid">
      ${state.profilePosts
        .map((post) => {
          const safeImg = sanitizeUrl(post.imageUrl);
          return `
          <button type="button" class="photo-tile" data-open-post="${post.id}" aria-label="Open post">
            ${
              safeImg
                ? `<img src="${escapeHtml(safeImg)}" alt="${escapeHtml(post.caption || 'User post')}" loading="lazy" referrerpolicy="no-referrer" />`
                : `<div class="media-fallback">Photo</div>`
            }
            <div class="photo-tile-overlay">
              <span class="photo-tile-stat">${icons.heart} <span class="tabular-nums">${post.likesCount}</span></span>
              <span class="photo-tile-stat">${icons.comment} <span class="tabular-nums">${post.commentsCount}</span></span>
            </div>
          </button>
        `;
        })
        .join('')}
    </div>
  `
    : `
    <div class="empty-state">
      <div class="empty-state-icon">${icons.image}</div>
      <h3>${p.isOwnProfile ? 'Share your first photo' : 'No posts yet'}</h3>
      <p>${
        p.isOwnProfile
          ? 'Photos you share on Vantage will appear in your profile gallery.'
          : `@${escapeHtml(p.username)} has not published any posts yet.`
      }</p>
      ${p.isOwnProfile ? `<button type="button" class="btn btn-primary" id="profile-create-btn">Create Post</button>` : ''}
    </div>
  `;

  root.innerHTML = `
    <div class="page-container">
      <header class="profile-header">
        ${
          p.isOwnProfile
            ? renderAvatar(p.avatarUrl, p.fullName, 'avatar-lg')
            : renderAvatarWithPresence({ ...p, isOnline }, 'avatar-lg')
        }
        <div style="flex:1;min-width:0;">
          <div class="profile-top-row">
            <h1 class="profile-username">${escapeHtml(p.username)}</h1>
            <div class="profile-actions">
              ${
                p.isOwnProfile
                  ? `
                <button type="button" class="btn btn-secondary btn-sm" id="edit-profile-btn">Edit Profile</button>
                <button type="button" class="btn btn-ghost btn-sm" id="profile-settings-btn">Settings</button>
              `
                  : `
                <button type="button" class="btn btn-sm ${p.isFollowing ? 'btn-secondary' : 'btn-primary'}" data-follow-btn="${p.id}">
                  ${p.isFollowing ? 'Following' : 'Follow'}
                </button>
                <button type="button" class="btn btn-secondary btn-sm" id="profile-message-btn">
                  ${icons.messages}
                  <span>Message</span>
                </button>
              `
              }
            </div>
          </div>

          ${
            !p.isOwnProfile
              ? `<div style="margin:-8px 0 12px;"><span id="profile-presence-text" class="chat-partner-status ${isOnline ? 'online' : ''}">${isOnline ? 'Active now' : p.lastSeen ? `Last seen ${escapeHtml(formatRelativeTime(p.lastSeen))}` : 'Offline'}</span></div>`
              : ''
          }

          <div class="profile-stats">
            <div class="profile-stat-btn">
              <strong class="tabular-nums">${p.postsCount}</strong>
              <span>posts</span>
            </div>
            <button type="button" class="profile-stat-btn" id="open-followers-btn">
              <strong class="tabular-nums" id="profile-followers-count">${p.followersCount}</strong>
              <span>followers</span>
            </button>
            <button type="button" class="profile-stat-btn" id="open-following-btn">
              <strong class="tabular-nums" id="profile-following-count">${p.followingCount}</strong>
              <span>following</span>
            </button>
          </div>

          <p class="profile-fullname">${escapeHtml(p.fullName)}</p>
          ${p.bio ? `<p class="profile-bio">${escapeHtml(p.bio)}</p>` : ''}
        </div>
      </header>

      <section>
        ${postsHtml}
      </section>
    </div>
  `;

  bindUserInteractionButtons(root);
  root.querySelectorAll('[data-open-post]').forEach((btn) => {
    btn.addEventListener('click', () => openPostDetailModal(Number(btn.getAttribute('data-open-post'))));
  });

  document.getElementById('profile-message-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('profile-message-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await api.openConversation(p.id);
      if (res.conversation) {
        const idx = state.conversations.findIndex((c) => c.id === res.conversation.id);
        if (idx === -1) {
          state.conversations.unshift(res.conversation);
        }
      }
      await navigateTo('messages', res.conversation.id);
    } catch (err) {
      if (btn) btn.disabled = false;
      showToast(err.message, 'error');
    }
  });

  document.getElementById('edit-profile-btn')?.addEventListener('click', openEditProfileModal);
  document.getElementById('profile-settings-btn')?.addEventListener('click', () => navigateTo('settings'));
  document.getElementById('profile-create-btn')?.addEventListener('click', openCreatePostModal);
  document.getElementById('open-followers-btn')?.addEventListener('click', () =>
    openFollowListModal(p.id, 'Followers', 'followers')
  );
  document.getElementById('open-following-btn')?.addEventListener('click', () =>
    openFollowListModal(p.id, 'Following', 'following')
  );
}

async function openFollowListModal(userId, title, type) {
  openModal({
    title,
    bodyHtml: `<div class="loading-state"><span class="spinner"></span><span>Loading...</span></div>`,
  });

  try {
    const res = type === 'followers' ? await api.getFollowers(userId) : await api.getFollowing(userId);
    const users = res.users || [];

    openModal({
      title,
      bodyHtml: users.length
        ? users
            .map(
              (u) => `
          <div class="user-row" style="border-bottom:1px solid var(--border-hairline);padding:10px 0;">
            <button type="button" class="user-row-info" data-open-profile="${escapeHtml(u.username)}">
              ${renderAvatar(u.avatarUrl, u.fullName, 'avatar-sm')}
              <div class="user-row-text">
                <span class="user-row-name">${escapeHtml(u.username)}</span>
                <span class="user-row-sub">${escapeHtml(u.fullName)}</span>
              </div>
            </button>
            ${
              u.id !== state.user.id
                ? `<button type="button" class="btn btn-sm ${u.isFollowing ? 'btn-secondary' : 'btn-primary'}" data-follow-btn="${u.id}">
                    ${u.isFollowing ? 'Following' : 'Follow'}
                  </button>`
                : ''
            }
          </div>
        `
            )
            .join('')
        : `<p style="text-align:center;color:var(--text-muted);margin:16px 0;">No ${title.toLowerCase()} yet.</p>`,
      onMount: (bodyEl) => {
        bindUserInteractionButtons(bodyEl);
      },
    });
  } catch (err) {
    openModal({
      title,
      bodyHtml: `<div class="alert-banner error">${escapeHtml(err.message)}</div>`,
    });
  }
}

function openEditProfileModal() {
  if (!state.user) return;
  let selectedAvatarFile = null;
  let removeAvatarFlag = false;

  openModal({
    title: 'Edit Profile',
    bodyHtml: `
      <form id="edit-profile-form" novalidate>
        <div id="edit-profile-error"></div>

        <div style="display:flex;align-items:center;gap:16px;margin-bottom:20px;">
          <div id="edit-avatar-preview">
            ${renderAvatar(state.user.avatarUrl, state.user.fullName, 'avatar-lg')}
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <input type="file" id="avatar-file-input" accept="image/jpeg,image/png,image/webp,image/gif" hidden />
            <button type="button" class="btn btn-secondary btn-sm" id="choose-avatar-btn">Change Photo</button>
            ${
              state.user.avatarUrl
                ? `<button type="button" class="btn btn-ghost btn-sm" id="remove-avatar-btn" style="color:var(--accent-danger);">Remove Photo</button>`
                : ''
            }
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" for="edit-fullname">Full Name</label>
          <input class="form-input" id="edit-fullname" type="text" value="${escapeHtml(state.user.fullName)}" required />
          <div class="form-hint">Alphabets and spaces only.</div>
          <div class="form-error" id="err-edit-fullname"></div>
        </div>

        <div class="form-group">
          <label class="form-label" for="edit-username">Username</label>
          <input class="form-input" id="edit-username" type="text" value="${escapeHtml(state.user.username)}" required />
          <div class="form-error" id="err-edit-username"></div>
        </div>

        <div class="form-group">
          <label class="form-label" for="edit-bio">Bio</label>
          <textarea class="form-textarea" id="edit-bio" maxlength="300" placeholder="Tell people a bit about yourself...">${escapeHtml(state.user.bio || '')}</textarea>
          <div class="form-hint" id="edit-bio-count">${(state.user.bio || '').length} / 300</div>
        </div>

        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button type="button" class="btn btn-secondary" id="cancel-edit-profile">Cancel</button>
          <button type="submit" class="btn btn-primary" id="save-edit-profile">Save Profile</button>
        </div>
      </form>
    `,
    onMount: () => {
      const fileInput = document.getElementById('avatar-file-input');
      const previewWrap = document.getElementById('edit-avatar-preview');
      const fullNameInput = document.getElementById('edit-fullname');
      const usernameInput = document.getElementById('edit-username');
      const bioInput = document.getElementById('edit-bio');
      const errorBox = document.getElementById('edit-profile-error');

      document.getElementById('choose-avatar-btn')?.addEventListener('click', () => fileInput.click());
      document.getElementById('remove-avatar-btn')?.addEventListener('click', () => {
        selectedAvatarFile = null;
        removeAvatarFlag = true;
        previewWrap.innerHTML = renderAvatar('', fullNameInput.value || state.user.fullName, 'avatar-lg');
      });

      fileInput?.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) {
          errorBox.innerHTML = `<div class="alert-banner error">Profile photo must be 5 MB or smaller.</div>`;
          return;
        }
        selectedAvatarFile = file;
        removeAvatarFlag = false;
        const url = URL.createObjectURL(file);
        previewWrap.innerHTML = `<span class="avatar avatar-lg"><img src="${url}" alt="Avatar preview" /></span>`;
      });

      bioInput?.addEventListener('input', () => {
        document.getElementById('edit-bio-count').textContent = `${bioInput.value.length} / 300`;
      });

      fullNameInput?.addEventListener('input', () => {
        document.getElementById('err-edit-fullname').textContent = validateFullNameClient(fullNameInput.value);
      });

      document.getElementById('cancel-edit-profile')?.addEventListener('click', closeModal);

      document.getElementById('edit-profile-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        errorBox.innerHTML = '';

        const errName = validateFullNameClient(fullNameInput.value);
        const errUser = validateUsernameClient(usernameInput.value);
        document.getElementById('err-edit-fullname').textContent = errName;
        document.getElementById('err-edit-username').textContent = errUser;
        if (errName || errUser) return;

        const btn = document.getElementById('save-edit-profile');
        btn.disabled = true;
        btn.textContent = 'Saving...';

        const fd = new FormData();
        fd.append('fullName', fullNameInput.value);
        fd.append('username', usernameInput.value);
        fd.append('bio', bioInput.value.trim());
        if (removeAvatarFlag) fd.append('removeAvatar', 'true');
        if (selectedAvatarFile) fd.append('avatar', selectedAvatarFile);

        try {
          const res = await api.updateProfile(fd);
          state.user = res.user;
          closeModal();
          showToast('Profile updated!', 'success');
          if (state.activeView === 'profile') {
            state.profileUsername = res.user.username;
            renderApp();
            await loadProfileData(res.user.username);
          } else {
            renderApp();
          }
        } catch (err) {
          errorBox.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = 'Save Profile';
        }
      });
    },
  });
}

// ==================== Settings View ====================
function renderSettingsView() {
  const root = document.getElementById('view-root');
  if (!root || !state.user) return;

  root.innerHTML = `
    <div class="narrow-container">
      <div class="feed-header">
        <h1 class="page-title">Settings</h1>
      </div>

      <section class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;">
          <div>
            <h2 style="font-family:var(--font-display);font-size:17px;margin:0 0 4px;">Appearance</h2>
            <p style="margin:0;font-size:13.5px;color:var(--text-secondary);">Switch between light and dark interface themes.</p>
          </div>
          <button type="button" class="btn btn-secondary" id="settings-theme-btn">
            ${state.theme === 'dark' ? icons.sun : icons.moon}
            <span>${state.theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
          </button>
        </div>
      </section>

      <section class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:12px;">
            ${renderAvatar(state.user.avatarUrl, state.user.fullName, 'avatar-md')}
            <div>
              <div style="font-weight:700;">${escapeHtml(state.user.fullName)}</div>
              <div style="font-size:13px;color:var(--text-muted);">@${escapeHtml(state.user.username)} · ${escapeHtml(state.user.email)}</div>
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="settings-edit-profile-btn">Edit Profile</button>
        </div>
      </section>

      <section class="panel-card">
        <h2 style="font-family:var(--font-display);font-size:17px;margin:0 0 14px;">Change Password</h2>
        <div id="password-alert"></div>
        <form id="change-password-form" novalidate>
          <div class="form-group">
            <label class="form-label" for="current-password">Current Password</label>
            <input class="form-input" id="current-password" type="password" required />
          </div>
          <div class="form-group">
            <label class="form-label" for="new-password">New Password</label>
            <input class="form-input" id="new-password" type="password" placeholder="At least 6 characters" required />
          </div>
          <div class="form-group">
            <label class="form-label" for="confirm-new-password">Confirm New Password</label>
            <input class="form-input" id="confirm-new-password" type="password" required />
          </div>
          <button type="submit" class="btn btn-primary" id="save-password-btn">Update Password</button>
        </form>
      </section>

      <section class="panel-card">
        <h2 style="font-family:var(--font-display);font-size:17px;margin:0 0 6px;">Session & Account</h2>
        <p style="margin:0 0 16px;font-size:13.5px;color:var(--text-secondary);">Sign out of your current session or permanently delete your account.</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary" id="settings-logout-btn">${icons.logout} Sign Out</button>
          <button type="button" class="btn btn-danger" id="settings-delete-account-btn">Delete Account</button>
        </div>
      </section>
    </div>
  `;

  document.getElementById('settings-theme-btn')?.addEventListener('click', toggleTheme);
  document.getElementById('settings-edit-profile-btn')?.addEventListener('click', openEditProfileModal);
  document.getElementById('settings-logout-btn')?.addEventListener('click', handleLogout);
  document.getElementById('settings-delete-account-btn')?.addEventListener('click', openDeleteAccountModal);

  document.getElementById('change-password-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const alertEl = document.getElementById('password-alert');
    alertEl.innerHTML = '';

    const currentPassword = document.getElementById('current-password').value;
    const newPassword = document.getElementById('new-password').value;
    const confirmPassword = document.getElementById('confirm-new-password').value;

    if (!currentPassword || !newPassword) {
      alertEl.innerHTML = `<div class="alert-banner error">Please fill in all password fields.</div>`;
      return;
    }
    if (newPassword.length < 6) {
      alertEl.innerHTML = `<div class="alert-banner error">New password must be at least 6 characters.</div>`;
      return;
    }
    if (newPassword !== confirmPassword) {
      alertEl.innerHTML = `<div class="alert-banner error">New passwords do not match.</div>`;
      return;
    }

    const btn = document.getElementById('save-password-btn');
    btn.disabled = true;
    btn.textContent = 'Updating...';

    try {
      await api.updatePassword({ currentPassword, newPassword });
      alertEl.innerHTML = `<div class="alert-banner success">Password updated successfully.</div>`;
      document.getElementById('change-password-form').reset();
    } catch (err) {
      alertEl.innerHTML = `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Update Password';
    }
  });
}

function openDeleteAccountModal() {
  openModal({
    title: 'Delete Account',
    bodyHtml: `
      <form id="delete-account-form">
        <div id="delete-account-error"></div>
        <p style="margin:0 0 16px;font-size:14px;color:var(--text-secondary);">
          This action is permanent and will delete your profile, posts, likes, comments, and followers. Enter your password to confirm.
        </p>
        <div class="form-group">
          <label class="form-label" for="delete-account-password">Password</label>
          <input class="form-input" id="delete-account-password" type="password" required />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:10px;">
          <button type="button" class="btn btn-secondary" id="cancel-delete-account">Cancel</button>
          <button type="submit" class="btn btn-danger" id="confirm-delete-account">Permanently Delete</button>
        </div>
      </form>
    `,
    onMount: () => {
      document.getElementById('cancel-delete-account')?.addEventListener('click', closeModal);
      document.getElementById('delete-account-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const password = document.getElementById('delete-account-password').value;
        const btn = document.getElementById('confirm-delete-account');
        btn.disabled = true;
        btn.textContent = 'Deleting...';
        try {
          await api.deleteAccount(password);
          closeModal();
          stopNotifPolling();
          wsHasConnectedOnce = false;
          disconnectWebSocket();
          state.user = null;
          state.notifications = [];
          state.notifFilter = 'all';
          state.notificationsLoaded = false;
          state.notificationsDirty = true;
          state.notificationsLoading = false;
          state.conversations = [];
          state.messagesLoaded = false;
          state.messagesDirty = true;
          state.messagesLoading = false;
          state.messagesByConv = {};
          state.activeConversationId = null;
          state.activeMessages = [];
          state.chatReplyTargetByConv = {};
          state.emojiPickerOpen = false;
          state.lastNonMessageView = 'feed';
          state.replyTargetByPost = {};
          state.unreadCount = 0;
          state.unreadMessages = 0;
          state.authMode = 'register';
          renderApp();
          showToast('Your account has been deleted.');
        } catch (err) {
          document.getElementById('delete-account-error').innerHTML =
            `<div class="alert-banner error">${escapeHtml(err.message)}</div>`;
          btn.disabled = false;
          btn.textContent = 'Permanently Delete';
        }
      });
    },
  });
}

bootstrap();
