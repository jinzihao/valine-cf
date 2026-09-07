# valine-cf

English | [中文](README.zh-CN.md)

A drop-in Cloudflare backend for [Valine](https://valine.js.org/), so you can keep using Valine after LeanCloud's end-of-life (2027-01-12) without changing your frontend.

Valine 1.5.x talks to LeanCloud through a small REST API. `valine-cf` re-implements that API on **Cloudflare Workers** + **D1** + **R2**. The only change on your site is one line in your Valine init config.

---

## What you need

- A Cloudflare account (the free tier is enough for personal sites)
- [Node.js](https://nodejs.org/) and [Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/) installed
- A LeanCloud data export (`.tar.gz`) — download it from the LeanCloud dashboard before the shutdown

---

## 1. Install dependencies

```bash
git clone https://github.com/YOUR_USERNAME/valine-cf.git
cd valine-cf
npm install
```

## 2. Configure `wrangler.toml`

Edit `wrangler.toml` and replace the placeholders:

```toml
[vars]
APP_ID = "your-leancloud-app-id"
IMAGE_BASE_URL = "https://your-r2-public-domain.example.com"

[[d1_databases]]
database_name = "your-d1-database-name"
database_id = "your-d1-database-id"

[[r2_buckets]]
bucket_name = "your-r2-bucket-name"
```

- `APP_ID` is the same `appId` you pass to `new Valine({...})` today.
- `IMAGE_BASE_URL` is the public URL of your R2 bucket (used for inline images in comments). Leave it empty to serve images through the Worker instead.

## 3. Create the D1 database

```bash
wrangler d1 create your-d1-database-name
```

Copy the returned `database_id` into `wrangler.toml`.

Then create the tables and indexes:

```bash
wrangler d1 execute your-d1-database-name --remote --file=schema.sql
```

> Step 7 (`import_to_d1.py`) also applies `schema.sql` automatically before importing — only needed here if you start without existing LeanCloud data, or run the import with `--dry-run`/`--skip-wrangler`.

## 4. Create the R2 bucket

```bash
wrangler r2 bucket create your-r2-bucket-name
```

If you want images at a custom domain like `https://images.example.com`, attach that domain to the bucket in the Cloudflare dashboard and put it in `IMAGE_BASE_URL`.

## 5. Set your LeanCloud app key as a secret

```bash
wrangler secret put APP_KEY
# enter the same appKey you pass to new Valine({...}) today
```

## 6. Deploy the Worker

```bash
wrangler deploy
```

Note the deployed URL, e.g. `https://valine-cf.your-subdomain.workers.dev`.

## 7. Import your existing LeanCloud data

```bash
python import_to_d1.py /path/to/leancloud-export.tar.gz --db-name your-d1-database-name
```

The script extracts the `.tar.gz`, generates D1 SQL files, and runs `wrangler d1 execute` for you. Any comments too large for D1 are saved to `skipped_comments.json` so you can review them later.

> **Upgrading an existing deployment?** Run the one-time migrations for databases created before these optimizations existed:
>
> ```bash
> # has_img_data column + partial index + (url, created_at) composite index
> wrangler d1 execute your-d1-database-name --remote --file=migration_perf.sql
> # url_stats count cache (O(1) pagination counts instead of COUNT(*) over all comments)
> wrangler d1 execute your-d1-database-name --remote --file=migration_count_cache.sql
> ```

## 8. Point Valine at the new backend

In your site's Valine init, add `serverURLs`:

```js
new Valine({
  el: '#vcomments',
  appId: 'your-leancloud-app-id',
  appKey: 'your-leancloud-app-key',
  serverURLs: 'https://valine-cf.your-subdomain.workers.dev',
  // ... your other options
});
```

That's it. Refresh the page and your comments, replies, and visitor counts should work exactly as before.

---

## How it works (short version)

- `GET /1.1/classes/Comment` and `POST /1.1/classes/Comment` handle comment lists and submissions.
- `GET /1.1/cloudQuery` fetches nested replies.
- `GET/POST /1.1/classes/Counter` and `PUT /1.1/classes/Counter/:id` handle visitor counts.
- New comments containing inline `data:` images are automatically extracted, uploaded to R2, and rewritten to use your public R2 URL.
- A cron job also scans existing comments every 5 minutes and migrates any remaining inline images.

For the full API mapping, see `src/index.ts`.

---

## License

MIT
