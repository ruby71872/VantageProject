# Vantage

Vantage is a social community app with profiles, photo posts, comments, likes, notifications, and direct messaging. This source archive has been migrated from SQLite/local-disk uploads to Supabase PostgreSQL and Supabase Storage.

## Before deployment

1. Create a dedicated Supabase project for Vantage.
2. Open **SQL Editor** in that project and run `supabase/migrations/001_vantage_schema.sql` once.
3. In Render, create a new **Web Service** from this project repository or uploaded source.
4. Use **Build Command**: `npm install && npm run build`.
5. Use **Start Command**: `npm start`.
6. Add the environment variables listed in `.env.example` in Render's Environment settings. Use your own Supabase values; do not commit `.env` or expose `SUPABASE_SERVICE_ROLE_KEY` in frontend code.
7. Deploy and check `/api/health` first, then test registration, login, profile image upload, post image upload, comments, follow, direct messages, and WebSocket status.

## Important

- This migration has passed local JavaScript syntax checks only. It has **not** been tested against your live Supabase project or a live Render service.
- Existing SQLite data and files are not automatically imported. A fresh deployment uses an empty PostgreSQL database.
- Do not deploy until the migration SQL has been run and all environment variables are configured.
- For production, keep the Supabase service-role key only in Render's server environment. Never place it in browser JavaScript.

See `SUPABASE-MIGRATION-STATUS.md` for migration scope and known limitations.
