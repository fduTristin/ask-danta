"""Private local schedule. Synced snapshots replace only imported events."""
from datetime import date, datetime, timedelta
import json
from pathlib import Path
import sqlite3
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator


class EventInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=120)
    kind: Literal["course", "exam"]
    start: datetime
    end: datetime
    location: str = Field(default="", max_length=200)
    teacher: str = Field(default="", max_length=120)
    notes: str = Field(default="", max_length=2000)
    repeat_until: date | None = None

    @model_validator(mode="after")
    def valid_times(self):
        if self.start.tzinfo or self.end.tzinfo:
            raise ValueError("Use campus local time")
        if self.end.date() != self.start.date() or self.end <= self.start:
            raise ValueError("Start and end must be on the same day, in order")
        if self.repeat_until and not self.start.date() <= self.repeat_until <= self.start.date() + timedelta(days=366):
            raise ValueError("Repeat range must be within one year")
        return self


class ScheduleStore:
    def __init__(self, path: Path):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("CREATE TABLE IF NOT EXISTS schedule_events (id TEXT PRIMARY KEY, source TEXT NOT NULL, payload TEXT NOT NULL)")
        self.db.execute("CREATE TABLE IF NOT EXISTS schedule_meta (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)")
        self.db.commit()

    def read(self):
        events = [dict(json.loads(payload), id=id_, source=source) for id_, source, payload in self.db.execute("SELECT id, source, payload FROM schedule_events")]
        meta = self.db.execute("SELECT payload FROM schedule_meta WHERE id=1").fetchone()
        return {"events": sorted(events, key=lambda item: item["start"]), "sync": json.loads(meta[0]) if meta else None}

    def save(self, event: EventInput, id_: str | None = None):
        if id_:
            row = self.db.execute("SELECT source FROM schedule_events WHERE id=?", (id_,)).fetchone()
            if not row:
                raise HTTPException(404, "日程不存在。")
            if row[0] != "manual":
                raise HTTPException(409, "教务日程请通过重新同步更新。")
        id_ = id_ or str(uuid4())
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO schedule_events VALUES (?, 'manual', ?)", (id_, event.model_dump_json()))
        return self.read()

    def delete(self, id_: str):
        row = self.db.execute("SELECT source FROM schedule_events WHERE id=?", (id_,)).fetchone()
        if not row:
            raise HTTPException(404, "日程不存在。")
        if row[0] != "manual":
            raise HTTPException(409, "教务日程请通过重新同步更新。")
        with self.db:
            self.db.execute("DELETE FROM schedule_events WHERE id=?", (id_,))
        return self.read()

    def replace_sync(self, events: list[EventInput], meta: dict):
        with self.db:
            self.db.execute("DELETE FROM schedule_events WHERE source='academic'")
            self.db.executemany("INSERT INTO schedule_events VALUES (?, 'academic', ?)", [(str(uuid4()), event.model_dump_json()) for event in events])
            self.db.execute("INSERT OR REPLACE INTO schedule_meta VALUES (1, ?)", (json.dumps(meta, ensure_ascii=False),))
        return self.read()

    def clear_sync(self):
        with self.db:
            self.db.execute("DELETE FROM schedule_events WHERE source='academic'")
            self.db.execute("DELETE FROM schedule_meta")
        return self.read()
