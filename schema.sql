CREATE TABLE IF NOT EXISTS comments (
    object_id TEXT PRIMARY KEY,
    comment TEXT NOT NULL,
    nick TEXT,
    mail TEXT,
    link TEXT,
    ua TEXT,
    url TEXT NOT NULL,
    ip TEXT,
    QQAvatar TEXT,
    inserted_at TEXT,
    rid TEXT DEFAULT '',
    pid TEXT DEFAULT '',
    acl TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    has_img_data INTEGER NOT NULL DEFAULT 0
);
-- (url, created_at) covers listing: index-ordered walk, no sort over all rows of a url.
CREATE INDEX IF NOT EXISTS idx_comments_url_created ON comments(url, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_rid ON comments(rid);
-- Partial index so the image-migration cron only touches rows that still need work,
-- instead of a full-table LIKE '%data:%' scan every 5 minutes.
CREATE INDEX IF NOT EXISTS idx_comments_pending_img ON comments(object_id) WHERE has_img_data = 1;

CREATE TABLE IF NOT EXISTS counters (
    object_id TEXT PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    title TEXT,
    time INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_counters_url ON counters(url);

-- Cached top-level comment count per url, so pagination COUNT(*) is O(1)
-- instead of scanning every comment of the page.
CREATE TABLE IF NOT EXISTS url_stats (
    url TEXT PRIMARY KEY,
    top_count INTEGER NOT NULL DEFAULT 0
);
