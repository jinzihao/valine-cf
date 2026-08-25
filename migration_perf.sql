-- One-time performance migration for an existing valine-cf D1 database.
-- Run with:
--   wrangler d1 execute valine --file=migration_perf.sql --remote
-- (replace "valine" with your database name)

-- 1. Flag column for pending inline-image migration (partial index below).
ALTER TABLE comments ADD COLUMN has_img_data INTEGER NOT NULL DEFAULT 0;

-- 2. Backfill the flag. This is a one-off full scan of comments; after it runs,
--    the cron query uses the partial index and never scans the whole table again.
UPDATE comments SET has_img_data = 1 WHERE comment LIKE '%data:%';

-- 3. Composite index: comment listing by url is served as an ordered index walk
--    (ORDER BY created_at DESC LIMIT/OFFSET) instead of sorting all rows of a url.
CREATE INDEX IF NOT EXISTS idx_comments_url_created ON comments(url, created_at);

-- 4. Partial index for the cron: only rows still needing image migration are visible.
CREATE INDEX IF NOT EXISTS idx_comments_pending_img ON comments(object_id) WHERE has_img_data = 1;

-- 5. The old single-column url index is now redundant (leftmost prefix of the composite).
DROP INDEX IF EXISTS idx_comments_url;
