#!/usr/bin/env python3
"""
Import a LeanCloud .tar.gz export directly into Cloudflare D1.

Usage:
    python import_to_d1.py path/to/leancloud-export.tar.gz
    python import_to_d1.py path/to/leancloud-export.tar.gz --db-name my-d1-db --dry-run

Generates:
    d1_import_000.sql, d1_import_001.sql, ...
    skipped_comments.json

Then (unless --dry-run or --skip-wrangler) runs:
    wrangler d1 execute <db-name> --file=schema.sql --remote
    wrangler d1 execute <db-name> --file=d1_import_000.sql --remote
    ...
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROWS_PER_FILE = 5000
# D1 max SQL statement length is 100 KB; leave headroom for the other columns.
MAX_COMMENT_BYTES = 90000

MIME_TO_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/svg+xml": "svg",
    "image/gif": "gif",
    "/jpeg": "jpeg",
    "/png": "png",
}


def parse_args():
    parser = argparse.ArgumentParser(description="Import LeanCloud export into Cloudflare D1")
    parser.add_argument("tarball", help="Path to the LeanCloud .tar.gz export")
    parser.add_argument("--db-name", default="valine", help="D1 database name (default: valine)")
    parser.add_argument("--rows-per-file", type=int, default=ROWS_PER_FILE)
    parser.add_argument("--max-comment-bytes", type=int, default=MAX_COMMENT_BYTES)
    parser.add_argument("--dry-run", action="store_true", help="Generate SQL but do not run wrangler")
    parser.add_argument("--skip-wrangler", action="store_true", help="Generate SQL but do not run wrangler")
    parser.add_argument("--remote", action="store_true", default=True, help="Pass --remote to wrangler (default)")
    parser.add_argument("--local", dest="remote", action="store_false", help="Run wrangler against the local dev database")
    return parser.parse_args()


def class_from_filename(path):
    base = os.path.basename(path)
    name = base.split(".")[0]
    return name.lower()


def sql_str(value):
    if value is None:
        return "NULL"
    return "'" + str(value).replace("\x00", "").replace("'", "''") + "'"


def emit_comment(row):
    return (
        "INSERT OR REPLACE INTO comments "
        "(object_id, comment, nick, mail, link, ua, url, ip, QQAvatar, "
        "inserted_at, rid, pid, acl, created_at, updated_at) VALUES ("
        f"{sql_str(row.get('object_id'))}, {sql_str(row.get('comment'))}, {sql_str(row.get('nick'))}, "
        f"{sql_str(row.get('mail'))}, {sql_str(row.get('link'))}, {sql_str(row.get('ua'))}, "
        f"{sql_str(row.get('url'))}, {sql_str(row.get('ip'))}, {sql_str(row.get('QQAvatar'))}, "
        f"{sql_str(row.get('inserted_at'))}, {sql_str(row.get('rid'))}, {sql_str(row.get('pid'))}, "
        f"{sql_str(row.get('acl'))}, {sql_str(row.get('created_at'))}, {sql_str(row.get('updated_at'))});"
    )


def emit_counter(row):
    return (
        "INSERT OR REPLACE INTO counters "
        "(object_id, url, title, time, created_at, updated_at) VALUES ("
        f"{sql_str(row.get('object_id'))}, {sql_str(row.get('url'))}, {sql_str(row.get('title'))}, "
        f"{row.get('time', 0)}, {sql_str(row.get('created_at'))}, {sql_str(row.get('updated_at'))});"
    )


def parse_date(value):
    if isinstance(value, dict) and value.get("__type") == "Date":
        return value.get("iso")
    if isinstance(value, str):
        return value
    return None


def normalize_comment_record(raw):
    return {
        "object_id": raw["objectId"],
        "comment": raw.get("comment", ""),
        "nick": raw.get("nick", ""),
        "mail": raw.get("mail", ""),
        "link": raw.get("link", ""),
        "ua": raw.get("ua", ""),
        "url": raw.get("url", ""),
        "ip": raw.get("ip", ""),
        "QQAvatar": raw.get("QQAvatar", ""),
        "inserted_at": parse_date(raw.get("insertedAt")) or raw.get("createdAt", ""),
        "rid": raw.get("rid", "") or "",
        "pid": raw.get("pid", "") or "",
        "acl": json.dumps(raw.get("ACL", {"*": {"read": True}})),
        "created_at": raw.get("createdAt", ""),
        "updated_at": raw.get("updatedAt", ""),
    }


def normalize_counter_record(raw):
    return {
        "object_id": raw["objectId"],
        "url": raw.get("url", ""),
        "title": raw.get("title", ""),
        "time": int(raw.get("time", 0)),
        "created_at": raw.get("createdAt", ""),
        "updated_at": raw.get("updatedAt", ""),
    }


def iter_jsonl_records(path):
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            yield json.loads(line)


def write_sql_file(index, lines):
    path = f"d1_import_{index:03d}.sql"
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return path


def run_wrangler(db_name, files, remote):
    remote_flag = ["--remote"] if remote else []
    commands = [["wrangler", "d1", "execute", db_name, "--file=schema.sql", *remote_flag]]
    for f in files:
        commands.append(["wrangler", "d1", "execute", db_name, f"--file={f}", *remote_flag])

    for cmd in commands:
        print("Running:", " ".join(cmd))
        subprocess.run(cmd, check=True)


def main():
    args = parse_args()

    statements = []
    skipped = []
    imported_comments = 0
    imported_counters = 0

    with tempfile.TemporaryDirectory() as tmpdir:
        with tarfile.open(args.tarball, "r:gz") as tar:
            tar.extractall(path=tmpdir)

        for root, _dirs, files in os.walk(tmpdir):
            for name in sorted(files):
                if not (name.lower().endswith(".jsonl") or name.lower().endswith(".json")):
                    continue
                path = os.path.join(root, name)
                cls = class_from_filename(name)
                print(f"Processing {name} ...")

                for raw in iter_jsonl_records(path):
                    if cls == "comment":
                        comment_bytes = len((raw.get("comment") or "").encode("utf-8"))
                        if comment_bytes > args.max_comment_bytes:
                            skipped.append(raw)
                            continue
                        statements.append(emit_comment(normalize_comment_record(raw)))
                        imported_comments += 1
                    elif cls == "counter":
                        statements.append(emit_counter(normalize_counter_record(raw)))
                        imported_counters += 1

    sql_files = []
    if statements:
        # Rebuild the cached top-level comment counts after all inserts.
        statements.append(
            "INSERT INTO url_stats (url, top_count) "
            "SELECT url, COUNT(*) FROM comments WHERE rid IS NULL OR rid = '' GROUP BY url "
            "ON CONFLICT(url) DO UPDATE SET top_count = excluded.top_count;"
        )
    for i in range(0, len(statements), args.rows_per_file):
        chunk = statements[i : i + args.rows_per_file]
        lines = ["-- D1 import generated from LeanCloud export"]
        lines.extend(chunk)
        sql_files.append(write_sql_file(i // args.rows_per_file, lines))

    if skipped:
        with open("skipped_comments.json", "w", encoding="utf-8") as f:
            json.dump(skipped, f, ensure_ascii=False, indent=2)

    print(f"Imported {imported_comments} comments, {imported_counters} counters")
    print(f"Skipped {len(skipped)} oversized comments")
    print(f"Wrote {len(sql_files)} SQL file(s)")

    if not args.dry_run and not args.skip_wrangler:
        run_wrangler(args.db_name, sql_files, args.remote)


if __name__ == "__main__":
    main()
