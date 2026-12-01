#!/usr/bin/python3
"""Collect structured AgentDesk infrastructure failures. Never execute incident data.

Two sources:
- group chat: state events of the orchestrator (its own database, read-only);
- single chats and handoffs: reports the desktop sends over SSH (`agentdesk-cli.js incident`), which land as JSON
  files in /var/lib/agentdesk-orchestrator/repair-spool. The device is the one of the SSH key that sent it.

Only reason codes and fixed fields go into the index. Text from the person's computer (error messages) is untrusted
data: it is kept apart in untrusted/<id>.txt, cut to 4 KiB, without control characters, readable by root only.
Records of the same task or chat, device and reason within ten minutes are merged; everything is kept 90 days.
"""
import argparse
import json
import os
import re
import shutil
import sqlite3
import tarfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

DATABASE = Path("/var/lib/agentdesk-orchestrator/orchestrator.sqlite")
SPOOL = Path("/var/lib/agentdesk-orchestrator/repair-spool")
ARCHIVE = Path("/var/lib/agentdesk-repairs")
# Group chat: the orchestrator's own failure details. snapshot_takeover_started marks that the 0.6.0 recovery (read
# again, check the connection, retry) did not help and the lead took over: the known fixes have failed.
GROUP_REASONS = {"project_snapshot_failed", "project_sync_failed", "git_timeout", "command_timeout",
                 "review_snapshot_failed", "local_operation_unknown", "bridge_offline", "snapshot_takeover_started"}
# Single chats and handoffs, reported by the desktop after its own retries: start failed, mount failed, handoff not
# confirmed within 3 minutes, handoff target failed to start.
CLIENT_REASONS = {"cli_start_failed", "cli_mount_failed", "handoff_unacked", "handoff_target_failed"}
REASONS = GROUP_REASONS | CLIENT_REASONS
GROUP_KINDS = {"state", "plan"}
DEVICE = re.compile(r"[a-zA-Z0-9_-]{1,64}")
ID = re.compile(r"[a-f0-9-]{36}")
CHAT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
KEEP = timedelta(days=90)
UNTRUSTED_LIMIT = 4096


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def untrusted(text):
    """Untrusted text from the person's computer: no control characters (newline and tab stay), at most 4 KiB."""
    data = CONTROL.sub("", str(text or "")).encode("utf-8")[:UNTRUSTED_LIMIT]
    return data.decode("utf-8", errors="ignore")


def open_index(archive):
    archive.mkdir(mode=0o700, exist_ok=True)
    index = sqlite3.connect(archive / "index.sqlite")
    index.executescript("""
      CREATE TABLE IF NOT EXISTS cursor_state (seq INTEGER NOT NULL);
      INSERT INTO cursor_state SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM cursor_state);
      CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY, task TEXT, device TEXT, reason TEXT,
        first_seen TEXT, last_seen TEXT, occurrences INTEGER);
      CREATE INDEX IF NOT EXISTS recent ON incidents(task,device,reason,last_seen);
      CREATE TABLE IF NOT EXISTS spool_seen (name TEXT PRIMARY KEY, seen TEXT NOT NULL);
    """)
    have = {row[1] for row in index.execute("PRAGMA table_info(incidents)")}
    for column, kind in (("source", "TEXT DEFAULT 'group'"), ("chat", "TEXT"), ("project", "TEXT"), ("fields", "TEXT"),
                         ("status", "TEXT DEFAULT 'recorded'"), ("repair_dir", "TEXT"), ("repaired_at", "TEXT")):
        if column not in have:
            index.execute(f"ALTER TABLE incidents ADD COLUMN {column} {kind}")
    return index


def merge(index, key_column, key, device, reason, moment, at, insert):
    prior = index.execute(f"""
      SELECT id FROM incidents WHERE {key_column}=? AND device=? AND reason=?
      AND first_seen BETWEEN ? AND ? ORDER BY first_seen DESC LIMIT 1
    """, (key, device, reason, stamp(at - timedelta(minutes=10)), moment)).fetchone()
    if prior:
        index.execute("UPDATE incidents SET last_seen=max(last_seen,?),occurrences=occurrences+1 WHERE id=?", (moment, prior[0]))
        return prior[0], False
    return insert(), True


def scan_group(source, index, now):
    seq, = index.execute("SELECT seq FROM cursor_state").fetchone()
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
            if (event.get("kind") not in GROUP_KINDS or detail not in GROUP_REASONS
                    or not DEVICE.fullmatch(device) or not at.tzinfo
                    or not now - KEEP <= at <= now + timedelta(minutes=1)):
                continue
        except (ValueError, TypeError, KeyError, AttributeError):
            continue
        moment = stamp(at)
        merge(index, "task", task, device, detail, moment, at, lambda: index.execute(
            "INSERT INTO incidents(id,task,device,reason,first_seen,last_seen,occurrences,source,status) VALUES(?,?,?,?,?,?,1,'group','recorded')",
            (seq, task, device, detail, moment, moment)).lastrowid)
    index.execute("UPDATE cursor_state SET seq=?", (seq,))


def scan_spool(spool, index, archive, now):
    if not spool.is_dir():
        return
    index.execute("DELETE FROM spool_seen WHERE seen < ?", (stamp(now - timedelta(days=4)),))
    for path in sorted(spool.iterdir()):
        name = path.name
        if not re.fullmatch(r"\d{10,16}-[A-Za-z0-9_-]{1,64}-[a-f0-9]{8}\.json", name):
            continue
        if index.execute("SELECT 1 FROM spool_seen WHERE name=?", (name,)).fetchone():
            continue
        index.execute("INSERT INTO spool_seen VALUES(?,?)", (name, stamp(now)))
        try:
            if path.is_symlink() or path.stat().st_size > 32768:
                continue
            record = json.loads(path.read_text("utf-8"))
            reason, device, chat, project = record["reason"], record["device"], record["chatId"], record["projectId"]
            at = datetime.fromisoformat(record["receivedAt"].replace("Z", "+00:00"))
            if (reason not in CLIENT_REASONS or not DEVICE.fullmatch(device) or not CHAT.fullmatch(chat)
                    or not CHAT.fullmatch(project) or not at.tzinfo or not now - KEEP <= at <= now + timedelta(minutes=1)):
                continue
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            continue
        fields = {key: record[key] for key in ("clientVersion", "os", "at", "exitCode")
                  if isinstance(record.get(key), (str, int)) and len(str(record[key])) <= 64}
        moment = stamp(at)
        incident, created = merge(index, "chat", chat, device, reason, moment, at, lambda: index.execute(
            "INSERT INTO incidents(task,device,reason,first_seen,last_seen,occurrences,source,chat,project,fields,status) "
            "VALUES(NULL,?,?,?,?,1,'client',?,?,?,'recorded')",
            (device, reason, moment, moment, chat, project, json.dumps(fields))).lastrowid)
        text = untrusted(record.get("untrusted"))
        if text and created:
            folder = archive / "untrusted"
            folder.mkdir(mode=0o700, exist_ok=True)
            target = folder / f"{incident}.txt"
            descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(text)


def scan(database, archive, now, spool=SPOOL):
    index = open_index(archive)
    source = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) if database.exists() else None
    try:
        with index:
            index.execute("BEGIN IMMEDIATE")
            cutoff = stamp(now - KEEP)
            for (old,) in index.execute("SELECT id FROM incidents WHERE last_seen < ?", (cutoff,)).fetchall():
                try:
                    (archive / "untrusted" / f"{old}.txt").unlink()
                except OSError:
                    pass
            index.execute("DELETE FROM incidents WHERE last_seen < ?", (cutoff,))
            if source is not None:
                source.execute("PRAGMA trusted_schema=OFF")
                source.execute("PRAGMA query_only=ON")
                scan_group(source, index, now)
            scan_spool(spool, index, archive, now)
    finally:
        if source is not None:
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
        out = []
        for row in rows:
            item = dict(row)
            item["status"] = item.get("status") or "recorded"
            if item.get("fields"):
                try:
                    item["fields"] = json.loads(item["fields"])
                except ValueError:
                    pass
            out.append(item)
        return out
    finally:
        db.close()


def repair_dir(archive, incident):
    found = records(archive, incident)
    if not found or not found[0].get("repair_dir"):
        raise SystemExit(f"故障 {incident} 没有修复记录\n")
    folder = Path(found[0]["repair_dir"]).resolve()
    if folder.parent != archive.resolve():
        raise SystemExit("修复记录位置不对\n")
    return found[0], folder


def show(archive, incident):
    record, folder = repair_dir(archive, incident)
    print(json.dumps(record, indent=2, ensure_ascii=False))
    for name in ("incident.json", "REPORT.md"):
        path = folder / name
        if path.exists():
            print(f"\n===== {name} =====\n" + path.read_text("utf-8", errors="replace"))
    actions = folder / "actions.jsonl"
    if actions.exists():
        print("\n===== 每一步 =====")
        for line in actions.read_text("utf-8", errors="replace").splitlines():
            print(line)


def undo(archive, incident):
    """Puts back the system files this repair changed, from its backup/ (paths kept as backup/<absolute path>)."""
    _record, folder = repair_dir(archive, incident)
    backup = folder / "backup"
    restored = []
    if backup.is_dir():
        for path in sorted(backup.rglob("*")):
            if path.is_dir() or path.is_symlink():
                continue
            target = Path("/") / path.relative_to(backup)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
            restored.append(str(target))
    with open(folder / "actions.jsonl", "a", encoding="utf-8") as handle:
        handle.write(json.dumps({"at": stamp(datetime.now(timezone.utc)), "by": "admin", "action": "undo",
                                 "restored": restored}, ensure_ascii=False) + "\n")
    print(json.dumps({"restored": restored}, indent=2, ensure_ascii=False))


def export(archive, days, out=None):
    since = time.time() - days * 86400
    target = Path(out or f"/root/agentdesk-repair-reports-{datetime.now().strftime('%Y%m%d')}.tar.gz")
    count = 0
    with tarfile.open(target, "w:gz") as tar:
        for folder in sorted(archive.iterdir()):
            report = folder / "REPORT.md"
            if folder.is_dir() and report.exists() and report.stat().st_mtime >= since:
                tar.add(report, arcname=f"{folder.name}/REPORT.md")
                incident = folder / "incident.json"
                if incident.exists():
                    tar.add(incident, arcname=f"{folder.name}/incident.json")
                count += 1
    os.chmod(target, 0o600)
    print(json.dumps({"file": str(target), "reports": count}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="AgentDesk 管理员故障记录与修复")
    parser.add_argument("--version", action="version", version="AgentDesk 0.7.0")
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("scan")
    sub.add_parser("list")
    sub.add_parser("show").add_argument("id", type=int)
    sub.add_parser("undo").add_argument("id", type=int)
    exporting = sub.add_parser("export")
    exporting.add_argument("days", type=int)
    exporting.add_argument("--out")
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.exit(1, "仅限管理员读取故障记录\n")
    os.umask(0o077)
    if args.action == "scan":
        scan(DATABASE, ARCHIVE, datetime.now(timezone.utc))
    elif args.action == "list":
        print(json.dumps(records(ARCHIVE), indent=2, ensure_ascii=False))
    elif args.action == "show":
        show(ARCHIVE, args.id)
    elif args.action == "undo":
        undo(ARCHIVE, args.id)
    else:
        export(ARCHIVE, max(1, args.days), args.out)
