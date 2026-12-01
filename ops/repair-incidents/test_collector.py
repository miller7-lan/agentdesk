import json
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from collector import records, scan, stamp


class IncidentTest(unittest.TestCase):
    def test_ingest_retry_deduplication_redaction_and_retention(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder) / "source.sqlite"
            archive = Path(folder) / "archive"
            now = datetime.now(timezone.utc)
            task = str(uuid4())
            with sqlite3.connect(db) as conn:
                conn.execute("CREATE TABLE events(sequence INTEGER PRIMARY KEY,task_id TEXT,document TEXT)")
                for minutes, detail in [(12, "project_snapshot_failed:PRIVATE"), (11, "project_snapshot_failed"),
                                        (1, "project_snapshot_failed"), (0, "unknown"), (0, "cli_project_mismatch"),
                                        (0, "mount_failed"), (0, "handoff_missing")]:
                    event = dict(owner="mac", kind="state", detail=detail, prompt="PRIVATE", time=stamp(now-timedelta(minutes=minutes)))
                    conn.execute("INSERT INTO events(task_id,document) VALUES(?,?)", (task, json.dumps(event)))
            scan(db, archive, now)
            scan(db, archive, now)
            rows = records(archive)
            self.assertEqual([row["occurrences"] for row in rows], [1, 2])
            self.assertNotIn("PRIVATE", json.dumps(rows))
            self.assertEqual(records(archive, rows[0]["id"]), rows[:1])
            scan(db, archive, now + timedelta(days=91))
            self.assertEqual(records(archive), [])
