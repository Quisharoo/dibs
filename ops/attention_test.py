import json
from pathlib import Path
import tempfile
import unittest

import attention


def write(path, entries):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(e) + "\n" for e in entries))


class Attention(unittest.TestCase):
    def test_counts_only_what_the_owner_typed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            user = lambda at, content, **k: dict(type="user", timestamp=at, message=dict(content=content), **k)
            write(root / "claude/p/s.jsonl", [
                user("2026-12-20T08:00:00Z", "fix the claim error"),
                user("2026-12-20T08:10:00Z", [{"type": "text", "text": "and the trial"}]),
                user("2026-12-20T08:11:00Z", [{"type": "tool_result", "content": "ok"}]),
                user("2026-12-20T08:12:00Z", "<task-notification>done</task-notification>"),
                user("2026-12-20T08:13:00Z", "sub", isSidechain=True),
                user("2026-12-20T10:00:00Z", "later"),
                dict(type="assistant", timestamp="2026-12-20T08:01:00Z"),
            ])
            write(root / "codex/2026/12/20/r.jsonl", [
                dict(type="response_item", timestamp="2026-12-20T09:00:00Z",
                     payload=dict(role="user", content=[{"type": "input_text", "text": "steer"}])),
                dict(type="event_msg", timestamp="2026-12-20T09:00:00Z",
                     payload=dict(type="user_message", message="steer")),
                dict(type="event_msg", timestamp="2026-12-20T09:01:00Z",
                     payload=dict(type="user_message", message="# AGENTS.md instructions")),
            ])
            counted = attention.days(list(attention.claude_prompts(root / "claude"))
                                     + list(attention.codex_prompts(root / "codex")))
        day = counted["2026-12-20"]
        self.assertEqual(day["prompts"], 4)
        self.assertEqual(day["tools"], dict(claude=3, codex=1))
        # 08:00->08:10 (10m), ->09:00 capped 15m, ->10:00 capped 15m, plus 15m: 55m
        self.assertEqual(day["active_hours"], round(55 / 60, 2))
        self.assertEqual((day["first"], day["last"]), ("08:00", "10:00"))

    def test_sends_complete_unsent_days_and_quiet_ones(self):
        counted = {"2026-12-18": dict(day="2026-12-18", prompts=3, active_hours=1, tools={})}
        rows = attention.pending(counted, "2026-12-17", "2026-12-20")
        self.assertEqual([r["day"] for r in rows], ["2026-12-18", "2026-12-19"])
        self.assertEqual(rows[1]["prompts"], 0, "a quiet day is a zero, not a gap")


if __name__ == "__main__":
    unittest.main()
