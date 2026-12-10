# Vantage — Supabase migration status

Updated: 2026-12-10

## Converted in this working copy
- Express backend uses Supabase PostgreSQL through `pg`; all application SQL uses parameterized PostgreSQL placeholders.
- Dedicated `vantage` schema migration defines users, sessions, posts, comments, likes, followers, conversations, messages, starred messages, comment mentions, notifications, indexes, and the private Storage bucket.
- Registration, login, logout, current-user lookup, password updates, session creation/verification/deletion.
- Users: suggestions, search, mention suggestions, profile update, password change, account deletion, follow/unfollow, followers/following, profile and profile posts.
- Posts: feed, explore, detail, create/edit/delete, likes, comments, replies, mentions, and related notifications.
- Notifications: listing, filters, unread counts, mark-all-read, and mark-one-read.
- Direct messages: conversations, send, forward, delete, star, unread counts, reply references, and seen status.
- WebSocket authentication, presence, typing, message delivery, and seen-state updates.
- Image uploads use Multer memory storage, MIME/extension checks, image magic-byte checks, Supabase Storage object keys, and expiring signed URLs. No local-disk upload dependency remains.
- Browser URL sanitizer permits HTTPS signed image URLs from the private Supabase bucket.
- Removed the `better-sqlite3` dependency and legacy SQLite database module.

## Important limitations
- This is a source migration, not a verified live deployment. No Supabase credentials are included and no live database/Storage calls have been made.
- Run `supabase/migrations/001_vantage_schema.sql` once in the SQL Editor of the dedicated Vantage Supabase project before starting the app.
- Existing SQLite users, posts, messages, and uploaded files are not automatically copied into Supabase. This deployment starts with a new empty PostgreSQL database unless data is imported separately.
- The original repository did not include the referenced seed image assets in the ZIP, so demo seed media has not been migrated.
- Signed image URLs expire after seven days; the app refreshes them when API data is requested, but already-rendered tabs may need a refresh after expiry.
- Dependencies could not be installed in this runtime because package installation previously timed out. JavaScript syntax checks do not validate SQL execution or third-party package runtime compatibility.

## Render environment variables
Set these in Render (never commit secrets):
- `NODE_ENV=production`
- `DATABASE_URL` — Supabase PostgreSQL connection string; use the Supabase pooler if direct connections are unavailable on the hosting network.
- `PGSSLMODE=require`
- `PG_POOL_MAX=5`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY` — server-side only; never expose to frontend or paste into chat.
- `SUPABASE_STORAGE_BUCKET=vantage-media`
- `PORT` is supplied by Render automatically.

## Local checks
- `npm run build` — Node syntax checks for server-side JS.
- `npm run lint` — Node syntax checks for frontend JS.

Do not treat these checks as a substitute for end-to-end testing against the dedicated Supabase project.
