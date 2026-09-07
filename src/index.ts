/**
 * Cloudflare Worker + D1 backend compatible with Valine 1.5.x.
 *
 * Implements the same LeanCloud REST API subset as valine_backend.py:
 *   GET    /1.1/classes/Comment
 *   POST   /1.1/classes/Comment
 *   GET    /1.1/classes/Counter
 *   POST   /1.1/classes/Counter
 *   PUT    /1.1/classes/Counter/<objectId>
 *   GET    /1.1/cloudQuery
 */

export interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
  APP_ID: string;
  APP_KEY: string;
  CORS_ORIGIN: string;
  IMAGE_BASE_URL: string;
}

const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

function nowIso(): string {
  return new Date().toISOString();
}

function genObjectId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function md5Hex(input: string): Promise<string> {
  const buf = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("MD5", buf);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "image/gif": "gif",
  "/jpeg": "jpeg",
  "/png": "png",
};

const IMAGE_RE = /!\[([^\]]*)\]\(data:([^;]+)(?:;[^;]+)*;base64,([^)]+)\)/g;

function base64ToBytes(base64: string): Uint8Array {
  const normalized = base64.replace(/\s/g, "");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

function hasMigratableImage(comment: string): boolean {
  IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMAGE_RE.exec(comment)) !== null) {
    if (MIME_TO_EXT[match[2]]) return true;
  }
  return false;
}

async function processCommentImages(comment: string, env: Env): Promise<string> {
  let result = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  IMAGE_RE.lastIndex = 0;

  while ((match = IMAGE_RE.exec(comment)) !== null) {
    const [full, alt, mime, b64] = match;
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
      lastIndex = match.index + full.length;
      continue;
    }
    const bytes = base64ToBytes(b64);
    const hash = await sha1Hex(bytes);
    const filename = `${hash}.${ext}`;
    await env.IMAGES.put(filename, bytes, {
      httpMetadata: { contentType: mime },
    });
    const baseUrl = env.IMAGE_BASE_URL?.replace(/\/$/, "") ?? "";
    const imageUrl = baseUrl ? `${baseUrl}/${filename}` : `/static/comment/${filename}`;
    result += comment.slice(lastIndex, match.index);
    result += `![${alt}](${imageUrl})`;
    lastIndex = match.index + full.length;
  }
  result += comment.slice(lastIndex);
  return result;
}

async function verifyAuth(headers: Headers, env: Env): Promise<boolean> {
  if (headers.get("X-LC-Id") !== env.APP_ID) return false;
  if (headers.get("X-LC-Key") === env.APP_KEY) return true;

  const signHeader = headers.get("X-LC-Sign") || "";
  const parts = signHeader.split(",");
  if (parts.length < 2) return false;
  const [sign, tsStr] = parts;
  const ts = parseInt(tsStr, 10);
  if (Number.isNaN(ts)) return false;

  const now = Date.now();
  if (Math.abs(now - ts) > SIGNATURE_TOLERANCE_MS) return false;

  const expected = await md5Hex(`${ts}${env.APP_KEY}`);
  return sign.toLowerCase() === expected.toLowerCase();
}

function corsHeaders(env: Env): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": env.CORS_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-LC-Id, X-LC-Key, X-LC-Sign, X-LC-UA",
    "Access-Control-Expose-Headers": "*",
  };
}

function jsonResponse(data: unknown, status: number, env: Env): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(env),
    },
  });
}

function errorResponse(code: number, error: string, env: Env, status = 400): Response {
  return jsonResponse({ code, error }, status, env);
}

function handleOptions(env: Env): Response {
  return new Response(null, { status: 204, headers: corsHeaders(env) });
}

interface CommentRow {
  object_id: string;
  comment: string;
  nick: string | null;
  mail: string | null;
  link: string | null;
  ua: string | null;
  url: string;
  ip: string | null;
  QQAvatar: string | null;
  inserted_at: string | null;
  rid: string | null;
  pid: string | null;
  acl: string | null;
  created_at: string;
  updated_at: string;
}

function rowToComment(row: CommentRow, includeClassName = false): Record<string, unknown> {
  const data: Record<string, unknown> = {
    objectId: row.object_id,
    comment: row.comment,
    nick: row.nick ?? "",
    mail: row.mail ?? "",
    link: row.link ?? "",
    ua: row.ua ?? "",
    url: row.url,
    ip: row.ip ?? "",
    QQAvatar: row.QQAvatar ?? "",
    rid: row.rid ?? "",
    pid: row.pid ?? "",
    ACL: row.acl ? JSON.parse(row.acl) : { "*": { read: true } },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.inserted_at) {
    data.insertedAt = { __type: "Date", iso: row.inserted_at };
  }
  if (includeClassName) {
    data.className = "Comment";
  }
  return data;
}

interface CounterRow {
  object_id: string;
  url: string;
  title: string | null;
  time: number;
  created_at: string;
  updated_at: string;
}

function rowToCounter(row: CounterRow): Record<string, unknown> {
  return {
    objectId: row.object_id,
    url: row.url,
    title: row.title ?? "",
    time: row.time,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isTopLevelOnly(where: Record<string, unknown>): boolean {
  const orFilter = where.$or;
  if (!Array.isArray(orFilter) || orFilter.length !== 2) return false;
  return (
    orFilter[0]?.rid?.$exists === false &&
    orFilter[1]?.rid === ""
  );
}

async function handleGetComments(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const where = JSON.parse(url.searchParams.get("where") || "{}") as Record<string, unknown>;
  const path = where.url as string;
  const limit = parseInt(url.searchParams.get("limit") || "100", 10);
  const skip = parseInt(url.searchParams.get("skip") || "0", 10);
  const count = url.searchParams.get("count") === "1";
  const topOnly = isTopLevelOnly(where);

  let sql = "SELECT * FROM comments WHERE url = ?";
  const params: (string | number)[] = [path];
  if (topOnly) {
    sql += " AND (rid IS NULL OR rid = '')";
  }
  sql += " ORDER BY created_at DESC LIMIT ? OFFSET ?";
  params.push(limit, skip);

  const { results } = await env.DB.prepare(sql).bind(...params).all<CommentRow>();
  const resp: Record<string, unknown> = {
    results: (results || []).map((r) => rowToComment(r)),
  };

  if (count) {
    // O(1) cached count maintained by handleCreateComment; a missing row means
    // the url has no top-level comments (deletion is not part of the API).
    const statsRes = await env.DB.prepare(
      "SELECT top_count FROM url_stats WHERE url = ?"
    )
      .bind(path)
      .first<{ top_count: number }>();
    resp.count = statsRes?.top_count ?? 0;
  }

  return jsonResponse(resp, 200, env);
}

async function handleCreateComment(request: Request, env: Env): Promise<Response> {
  const data = (await request.json()) as Record<string, unknown>;
  const oid = genObjectId();
  const ts = nowIso();
  const inserted = data.insertedAt as { __type: string; iso: string } | undefined;
  const originalComment = String(data.comment ?? "");
  const processedComment = await processCommentImages(originalComment, env);

  const rid = (data.rid as string) ?? "";
  await env.DB.prepare(
    `INSERT INTO comments
      (object_id, comment, nick, mail, link, ua, url, ip, QQAvatar,
       inserted_at, rid, pid, acl, created_at, updated_at, has_img_data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      oid,
      processedComment,
      data.nick ?? "",
      data.mail ?? "",
      data.link ?? "",
      data.ua ?? "",
      data.url ?? "",
      data.ip ?? "",
      data.QQAvatar ?? "",
      inserted?.iso ?? ts,
      rid,
      (data.pid as string) ?? "",
      JSON.stringify(data.ACL ?? { "*": { read: true } }),
      ts,
      ts,
      hasMigratableImage(processedComment) ? 1 : 0
    )
    .run();

  if (!rid) {
    // Keep the cached top-level count for pagination in sync (atomic upsert).
    await env.DB.prepare(
      `INSERT INTO url_stats (url, top_count) VALUES (?, 1)
       ON CONFLICT(url) DO UPDATE SET top_count = top_count + 1`
    )
      .bind((data.url as string) ?? "")
      .run();
  }

  return jsonResponse({ objectId: oid, createdAt: ts }, 201, env);
}

async function handleCloudQuery(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const cql = url.searchParams.get("cql") || "";
  const rids = [...cql.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  if (rids.length === 0) {
    return jsonResponse({ results: [] }, 200, env);
  }

  const placeholders = rids.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT * FROM comments WHERE rid IN (${placeholders}) ORDER BY created_at DESC`
  )
    .bind(...rids)
    .all<CommentRow>();

  return jsonResponse(
    {
      results: (results || []).map((r) => rowToComment(r)),
      className: "Comment",
    },
    200,
    env
  );
}

async function handleGetCounters(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const where = JSON.parse(url.searchParams.get("where") || "{}") as Record<string, unknown>;
  const urlEq = where.url as string | undefined;
  const urlIn = (where.url as Record<string, string[]> | undefined)?.$in;

  let results: CounterRow[] = [];
  if (Array.isArray(urlIn)) {
    const placeholders = urlIn.map(() => "?").join(",");
    const res = await env.DB.prepare(`SELECT * FROM counters WHERE url IN (${placeholders})`)
      .bind(...urlIn)
      .all<CounterRow>();
    results = (res.results || []) as CounterRow[];
  } else if (urlEq !== undefined) {
    const res = await env.DB.prepare("SELECT * FROM counters WHERE url = ?")
      .bind(urlEq)
      .all<CounterRow>();
    results = (res.results || []) as CounterRow[];
  }

  return jsonResponse({ results: results.map((r) => rowToCounter(r)) }, 200, env);
}

async function handleCreateCounter(request: Request, env: Env): Promise<Response> {
  const data = (await request.json()) as Record<string, unknown>;
  const url = (data.url as string) ?? "";

  const existing = await env.DB.prepare("SELECT * FROM counters WHERE url = ?")
    .bind(url)
    .first<CounterRow>();
  if (existing) {
    return jsonResponse(rowToCounter(existing), 200, env);
  }

  const oid = genObjectId();
  const ts = nowIso();
  let timeVal = 1;
  const timeField = data.time;
  if (typeof timeField === "number") {
    timeVal = timeField;
  } else if (
    typeof timeField === "object" &&
    timeField !== null &&
    (timeField as Record<string, unknown>).__op === "Increment"
  ) {
    timeVal = ((timeField as Record<string, unknown>).amount as number) ?? 1;
  }

  await env.DB.prepare(
    "INSERT INTO counters (object_id, url, title, time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  )
    .bind(oid, url, (data.title as string) ?? "", timeVal, ts, ts)
    .run();

  return jsonResponse({ objectId: oid, createdAt: ts }, 201, env);
}

async function handleIncrementCounter(request: Request, env: Env): Promise<Response> {
  const m = new URL(request.url).pathname.match(/\/1\.1\/classes\/Counter\/(.+)$/);
  if (!m) return errorResponse(404, "Not found", env, 404);
  const objectId = m[1];
  const ts = nowIso();

  const existing = await env.DB.prepare("SELECT * FROM counters WHERE object_id = ?")
    .bind(objectId)
    .first<CounterRow>();

  if (existing) {
    await env.DB.prepare(
      "UPDATE counters SET time = time + 1, updated_at = ? WHERE object_id = ?"
    )
      .bind(ts, objectId)
      .run();
  } else {
    await env.DB.prepare(
      "INSERT INTO counters (object_id, url, title, time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(objectId, "", "", 1, ts, ts)
      .run();
  }

  return jsonResponse({ updatedAt: ts }, 200, env);
}

async function handleMigrateImages(env: Env): Promise<Response> {
  const summary = await migrateImageBatch(env);
  return jsonResponse(summary, 200, env);
}

async function migrateImageBatch(env: Env): Promise<{ processed: number; updated: number; done: boolean }> {
  // Partial index on has_img_data keeps this O(pending rows), never a full-table scan.
  const { results } = await env.DB.prepare(
    "SELECT object_id, comment FROM comments WHERE has_img_data = 1 LIMIT 50"
  ).all<{ object_id: string; comment: string }>();

  let processed = 0;
  let updated = 0;
  for (const row of results || []) {
    const processedComment = await processCommentImages(row.comment, env);
    processed++;
    const changed = processedComment !== row.comment;
    if (changed) updated++;
    // Always clear the flag (unless migratable images somehow remain) so rows
    // are never rescanned; unsupported MIMEs get one pass too.
    await env.DB.prepare(
      "UPDATE comments SET comment = ?, has_img_data = ? WHERE object_id = ?"
    )
      .bind(processedComment, hasMigratableImage(processedComment) ? 1 : 0, row.object_id)
      .run();
  }

  return { processed, updated, done: (results || []).length === 0 };
}

async function handleServeImage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const m = url.pathname.match(/\/static\/comment\/(.+)$/);
  if (!m) return errorResponse(404, "Not found", env, 404);
  const filename = m[1];

  const obj = await env.IMAGES.get(filename);
  if (!obj) return errorResponse(404, "Not found", env, 404);

  const headers = new Headers();
  headers.set("Content-Type", obj.httpMetadata?.contentType ?? "application/octet-stream");
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  return new Response(obj.body, { status: 200, headers });
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(migrateImageBatch(env));
  },

  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return handleOptions(env);
    }

    // Public image assets do not require Valine auth.
    if (path.startsWith("/static/comment/") && request.method === "GET") {
      return handleServeImage(request, env);
    }

    if (!(await verifyAuth(request.headers, env))) {
      return errorResponse(401, "Unauthorized", env, 401);
    }

    try {
      if (path === "/1.1/classes/Comment") {
        if (request.method === "GET") return handleGetComments(request, env);
        if (request.method === "POST") return handleCreateComment(request, env);
      }
      if (path === "/1.1/classes/Counter") {
        if (request.method === "GET") return handleGetCounters(request, env);
        if (request.method === "POST") return handleCreateCounter(request, env);
      }
      if (path.startsWith("/1.1/classes/Counter/") && request.method === "PUT") {
        return handleIncrementCounter(request, env);
      }
      if (path === "/1.1/cloudQuery" && request.method === "GET") {
        return handleCloudQuery(request, env);
      }
      if (path === "/admin/migrate-images" && request.method === "POST") {
        return handleMigrateImages(env);
      }
      return errorResponse(404, "Not found", env, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal error";
      return errorResponse(500, message, env, 500);
    }
  },
};
