-- One-time migration: cached top-level comment counts for O(1) pagination COUNT(*).
-- Run with:
--   wrangler d1 execute valine --file=migration_count_cache.sql --remote
-- (replace "valine" with your database name)

CREATE TABLE IF NOT EXISTS url_stats (
    url TEXT PRIMARY KEY,
    top_count INTEGER NOT NULL DEFAULT 0
);

-- Backfill from existing comments. One unavoidable full scan of comments;
-- afterwards the worker maintains the table incrementally on every insert.
INSERT INTO url_stats (url, top_count)
SELECT url, COUNT(*) FROM comments WHERE rid IS NULL OR rid = '' GROUP BY url
ON CONFLICT(url) DO UPDATE SET top_count = excluded.top_count;
