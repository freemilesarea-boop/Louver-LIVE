#!/usr/bin/env python3
"""Why did live broadcasts drop? Read-only report from the production DB.

    서버에서:  python3 diag-disconnects.py [DB경로] [일수]

Opens the database read-only (`mode=ro`), so it is safe to run while every
broadcast is on air. Nothing here writes, and no stream key is printed:
broadcast_events carries FFmpeg's stderr after the core has masked it.

What counts as a drop: every FFmpeg launch logs a `spawn:` event, so the
launches after the first one for a broadcast are its reconnects. The FFmpeg
warnings logged in the minutes before each relaunch are what it said while it
was failing, and those are grouped so one bad file or one bad network minute
shows up as one line rather than five hundred.
"""
import re
import sqlite3
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

DB = sys.argv[1] if len(sys.argv) > 1 else "/mnt/HC_Volume_107274382/louver-data/cloud.db"
DAYS = int(sys.argv[2]) if len(sys.argv) > 2 else 7

con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
con.row_factory = sqlite3.Row
since = (datetime.now(timezone.utc) - timedelta(days=DAYS)).strftime("%Y-%m-%d %H:%M:%S")


def norm(msg: str) -> str:
    """One FFmpeg complaint, with the parts that differ every time removed."""
    m = msg[len("ffmpeg: "):] if msg.startswith("ffmpeg: ") else msg
    m = re.sub(r"@ 0x[0-9a-f]+", "@", m)
    m = re.sub(r"0x[0-9a-f]+", "#", m)
    m = re.sub(r"\d+(\.\d+)?", "#", m)
    m = re.sub(r"/[^ ]*/", "…/", m)
    return m.strip()[:140]


def kst(utc: str) -> str:
    try:
        return (datetime.strptime(utc[:19], "%Y-%m-%d %H:%M:%S") + timedelta(hours=9)).strftime("%m-%d %H:%M")
    except ValueError:
        return utc


rows = con.execute(
    """SELECT b.id, b.name, u.email, b.desired_state, b.runtime_state, b.restart_count,
              b.last_error, b.started_at, b.ffmpeg_exit_code
         FROM broadcasts b JOIN users u ON u.id = b.user_id
        WHERE b.desired_state = 'running'
           OR b.id IN (SELECT DISTINCT broadcast_id FROM broadcast_events WHERE at >= ?)""",
    (since,),
).fetchall()

print(f"=== 끊김 진단 (최근 {DAYS}일, 시각은 한국 시간) ===\n")

hourly = Counter()      # reconnects per hour across every broadcast
global_why = Counter()  # what FFmpeg said before a reconnect, everywhere
report = []

for b in rows:
    ev = con.execute(
        "SELECT at, level, message FROM broadcast_events WHERE broadcast_id=? ORDER BY id",
        (b["id"],),
    ).fetchall()
    if not ev:
        continue
    kept_from = ev[0]["at"]
    recent = [e for e in ev if e["at"] >= since]
    spawns = [e for e in recent if e["message"].startswith("spawn:")]
    reconnects = spawns[1:] if spawns and spawns[0] is recent[0] else spawns
    why = Counter()
    last_warn = []
    first = True
    for e in recent:
        if e["message"].startswith("spawn:"):
            if first and e is recent[0]:
                first = False
                continue
            first = False
            if last_warn:
                for w in set(last_warn[-5:]):
                    why[w] += 1
                    global_why[w] += 1
            hourly[kst(e["at"])[:8] + "시"] += 1
            last_warn = []
        elif e["level"] in ("warn", "error"):
            last_warn.append(norm(e["message"]))
    other = Counter(
        norm(e["message"]) for e in recent
        if e["level"] in ("warn", "error") and not e["message"].startswith("ffmpeg: ")
    )
    report.append((len(reconnects), b, kept_from, why, other, recent))

report.sort(key=lambda r: -r[0])
print(f"방송 {len(report)}개를 봤습니다 (송출 중이거나 최근 기록이 있는 것)\n")

for n, b, kept_from, why, other, recent in report:
    if n == 0 and not other and b["runtime_state"] in ("LIVE", "Live", "live"):
        continue
    print(f"--- {b['name']}  [{b['email']}]  id={b['id']}")
    print(f"    상태: 원함={b['desired_state']} 실제={b['runtime_state']}  누적재시작={b['restart_count']}  "
          f"마지막종료코드={b['ffmpeg_exit_code']}")
    print(f"    최근 {DAYS}일 재연결: {n}회   (기록은 {kst(kept_from)} 부터 남아 있음)")
    if b["last_error"]:
        print(f"    마지막 오류: {b['last_error'][:200]}")
    for w, c in why.most_common(4):
        print(f"      재연결 직전 FFmpeg {c}회: {w}")
    for w, c in other.most_common(4):
        print(f"      경고 {c}회: {w}")
    times = [kst(e["at"]) for e in recent if e["message"].startswith("spawn:")][-6:]
    if times:
        print(f"    최근 시작/재연결 시각: {', '.join(times)}")
    print()

quiet = sum(1 for r in report if r[0] == 0 and not r[4])
print(f"재연결 없이 조용한 방송: {quiet}개\n")

print("=== 재연결 직전 FFmpeg 가 한 말 (전체) ===")
for w, c in global_why.most_common(12):
    print(f"  {c:5d}  {w}")

print("\n=== 재연결이 몰린 시간대 (여러 방송이 같은 시각이면 서버·네트워크 쪽) ===")
for h, c in sorted(hourly.items(), key=lambda kv: -kv[1])[:12]:
    print(f"  {h}  {c}회")
