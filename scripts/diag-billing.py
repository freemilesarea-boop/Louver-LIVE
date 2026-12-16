#!/usr/bin/env python3
"""Who is behind on payment? Read-only report from the production DB.

    서버에서:  python3 diag-billing.py [DB경로]

Opens the database read-only, so it changes nothing and is safe at any time.
Looks at each member's most recent PayApp subscription and lists:

  * 결제 실패   — the last renewal failed (status payment_failed)
  * 기간 지남   — still active, but the paid-through date has passed and no
                  new payment has arrived since
  * 곧 만료     — the paid-through date is within the next 3 days

and, for each, whether an admin grant covers them anyway and how many of
their broadcasts are on air right now.
"""
import sqlite3
import sys
from datetime import datetime, timedelta, timezone

DB = sys.argv[1] if len(sys.argv) > 1 else "/mnt/HC_Volume_107274382/louver-data/cloud.db"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
con.row_factory = sqlite3.Row

now = datetime.now(timezone.utc)
today = now.strftime("%Y-%m-%d")
soon = (now + timedelta(days=3)).strftime("%Y-%m-%d")
nowts = now.strftime("%Y-%m-%d %H:%M:%S")


def kst(ts):
    if not ts:
        return "-"
    s = str(ts).replace("T", " ").replace("Z", "")[:19]
    try:
        return (datetime.strptime(s, "%Y-%m-%d %H:%M:%S") + timedelta(hours=9)).strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return str(ts)[:16]


latest = con.execute(
    """SELECT b.*, u.email
         FROM billing_subscriptions b JOIN users u ON u.id = b.user_id
        WHERE b.rowid = (SELECT b2.rowid FROM billing_subscriptions b2
                          WHERE b2.user_id = b.user_id
                            AND b2.status NOT IN ('pending','registration_failed')
                          ORDER BY b2.created_at DESC LIMIT 1)"""
).fetchall()


def grant(uid):
    r = con.execute(
        """SELECT plan_id, expires_at FROM admin_grants
            WHERE user_id=? AND revoked_at IS NULL AND starts_at<=? AND expires_at>?
            ORDER BY expires_at DESC LIMIT 1""",
        (uid, nowts, nowts),
    ).fetchone()
    return f"관리자 이용권 {r['plan_id']} ~{kst(r['expires_at'])[:10]}" if r else "없음"


def on_air(uid):
    return con.execute(
        "SELECT COUNT(*) FROM broadcasts WHERE user_id=? AND desired_state='running'", (uid,)
    ).fetchone()[0]


def last_event(uid):
    r = con.execute(
        """SELECT pay_state, amount_krw, pay_date, processed_at, outcome FROM billing_events
            WHERE user_id=? ORDER BY processed_at DESC LIMIT 1""",
        (uid,),
    ).fetchone()
    if not r:
        return "결제 기록 없음"
    return f"pay_state={r['pay_state']} {r['amount_krw']:,}원 {kst(r['pay_date'] or r['processed_at'])}"


groups = {"결제 실패": [], "기간 지남": [], "곧 만료": []}
active_total = 0
for b in latest:
    end = (b["current_period_end"] or "")[:10]
    if b["status"] in ("active", "cancel_at_period_end"):
        active_total += 1
    if b["status"] == "payment_failed":
        groups["결제 실패"].append(b)
    elif b["status"] == "active" and end and end < today:
        groups["기간 지남"].append(b)
    elif b["status"] == "active" and end and today <= end <= soon:
        groups["곧 만료"].append(b)

print(f"=== 미납·연체 점검 ({kst(nowts)} 한국 시간) ===")
print(f"정기결제 중인 회원: {active_total}명\n")

for name, rows in groups.items():
    print(f"--- {name}: {len(rows)}명")
    for b in rows:
        print(f"  {b['email']}  요금제={b['plan_id']} {b['amount_krw']:,}원  상태={b['status']}")
        print(f"      결제된 기간 끝: {kst(b['current_period_end'])}   마지막 결제: {kst(b['last_paid_at'])}")
        print(f"      마지막 결제 알림: {last_event(b['user_id'])}")
        print(f"      관리자 이용권: {grant(b['user_id'])}   지금 송출 중인 방송: {on_air(b['user_id'])}개")
    print()

print("pay_state: 4=결제완료, 1=요청, 10=대기, 8/32=요청취소, 9/64=승인취소, 99=기타(실패 등)")
