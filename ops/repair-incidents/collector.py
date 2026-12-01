#!/usr/bin/python3
"""Collect structured AgentDesk infrastructure failures. Never execute incident data."""
import argparse
import json
import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

DATABASE = Path("/var/lib/agentdesk-orchestrator/orchestrator.sqlite")
ARCHIVE = Path("/var/lib/agentdesk-repairs")
# 只采集群聊主控的 state 事件。原生单聊启动和转交经 SSH，需要另行接入上报。
REASONS = {"project_snapshot_failed", "project_sync_failed", "git_timeout", "command_timeout",
           "review_snapshot_failed", "local_operation_unknown", "bridge_offline"}
DEVICE = re.compile(r"[a-zA-Z0-9_-]{1,64}")
ID = re.compile(r"[a-f0-9-]{36}")
KEEP = timedelta(days=90)


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def scan(database, archive, now):
    archive.mkdir(mode=0o700, exist_ok=True)
    source = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)
    index = sqlite3.connect(archive / "index.sqlite")
    try:
        source.execute("PRAGMA trusted_schema=OFF")
        source.execute("PRAGMA query_only=ON")
        index.executescript("""
          CREATE TABLE IF NOT EXISTS cursor_state (seq INTEGER NOT NULL);
          INSERT INTO cursor_state SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM cursor_state);
          CREATE TABLE IF NOT EXISTS incidents (
            id INTEGER PRIMARY KEY, task TEXT, device TEXT, reason TEXT,
            first_seen TEXT, last_seen TEXT, occurrences INTEGER);
          CREATE INDEX IF NOT EXISTS recent ON incidents(task,device,reason,last_seen);
        """)
        with index:
            index.execute("BEGIN IMMEDIATE")
            seq, = index.execute("SELECT seq FROM cursor_state").fetchone()
            cutoff = stamp(now - KEEP)
            index.execute("DELETE FROM incidents WHERE last_seen < ?", (cutoff,))
            rows = source.execute("""
              SELECT sequence, task_id,
                CASE WHEN length(CAST(document AS BLOB)) <= 262144 THEN document END
              FROM events WHERE sequence > ? ORDER BY sequence LIMIT 5000
            """, (seq,))
            for seq, task, raw in rows:
                if not raw or not isinstance(task, str) or not ID.fullmatch(task):
                    continue
                try:
                    event = json.loads(raw)
                    detail = event["detail"].partition(":")[0]
                    device = event["owner"]
                    at = datetime.fromisoformat(event["time"].replace("Z", "+00:00"))
                    if (event.get("kind") != "state" or detail not in REASONS
                            or not DEVICE.fullmatch(device) or not at.tzinfo
                            or not now - KEEP <= at <= now + timedelta(minutes=1)):
                        continue
                except (ValueError, TypeError, KeyError, AttributeError):
                    continue
                moment = stamp(at)
                prior = index.execute("""
                  SELECT id FROM incidents WHERE task=? AND device=? AND reason=?
                  AND first_seen BETWEEN ? AND ? ORDER BY first_seen DESC LIMIT 1
                """, (task, device, detail, stamp(at-timedelta(minutes=10)), moment)).fetchone()
                if prior:
                    index.execute("UPDATE incidents SET last_seen=max(last_seen,?),occurrences=occurrences+1 WHERE id=?",
                                  (moment, prior[0]))
                else:
                    index.execute("INSERT INTO incidents VALUES(?,?,?,?,?,?,1)",
                                  (seq, task, device, detail, moment, moment))
            index.execute("UPDATE cursor_state SET seq=?", (seq,))
    finally:
        source.close()
        index.close()


def records(archive, incident=None):
    db = sqlite3.connect((archive / "index.sqlite").as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        if incident is None:
            rows = db.execute("SELECT * FROM incidents ORDER BY last_seen DESC LIMIT 100")
        else:
            rows = db.execute("SELECT * FROM incidents WHERE id=?", (incident,))
        return [dict(row, status="recorded") for row in rows]
    finally:
        db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="AgentDesk 管理员故障记录")
    parser.add_argument("--version", action="version", version="AgentDesk 0.6.0")
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("scan")
    sub.add_parser("list")
    sub.add_parser("show").add_argument("id", type=int)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.exit(1, "仅限管理员读取故障记录\n")
    os.umask(0o077)
    if args.action == "scan":
        scan(DATABASE, ARCHIVE, datetime.now(timezone.utc))
    else:
        print(json.dumps(records(ARCHIVE, getattr(args, "id", None)), indent=2))
