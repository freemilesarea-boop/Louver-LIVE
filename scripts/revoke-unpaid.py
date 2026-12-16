#!/usr/bin/env python3
"""요금 미납 회원의 이용권 회수.

사용 (서버에서, 호스트 python3):
    python3 - <DB 경로> <이메일>          # 미리보기 — 아무것도 바꾸지 않습니다
    python3 - <DB 경로> <이메일> --yes    # 실제로 회수

하는 일:
  * 정기결제 기록을 payment_failed 로 표시합니다. 해지(cancelled)가 아니어서
    페이앱 정기결제는 살아 있고, 회원이 잔액을 채워 다음 결제가 승인되면
    서버가 받는 결제완료 알림이 이용권을 자동으로 되살립니다.
  * 요금제를 none(미구독)으로 바꿉니다. 방송 시작·예약이 막히고, 송출 중인
    방송은 서버의 만료 점검이 1분 안에 끕니다.
  * 영상·채널·방송 설정 등 회원 데이터는 지우지 않습니다.
  * 바꾸기 전에 DB 를 같은 폴더에 백업하고, 관리자 감사 기록에 남깁니다.
"""
import json
import sqlite3
import sys
from datetime import datetime, timezone

if len(sys.argv) < 3:
    sys.exit("사용법: python3 - <DB 경로> <이메일> [--yes]")
db_path, email = sys.argv[1], sys.argv[2].strip().lower()
apply = "--yes" in sys.argv[3:]

NOW = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
c = sqlite3.connect(db_path, timeout=30)
c.row_factory = sqlite3.Row

u = c.execute("SELECT id, email, plan_id FROM users WHERE lower(email)=?", (email,)).fetchone()
if not u:
    sys.exit(f"회원이 없습니다: {email}")
uid = u["id"]
sub = c.execute("SELECT plan_id, status FROM subscriptions WHERE user_id=?", (uid,)).fetchone()
bill = c.execute(
    """SELECT id, plan_id, status, amount_krw, last_paid_at, current_period_end
       FROM billing_subscriptions
       WHERE user_id=? AND status NOT IN ('pending','registration_failed')
       ORDER BY created_at DESC LIMIT 1""",
    (uid,),
).fetchone()
grants = c.execute(
    """SELECT id, plan_id, expires_at FROM admin_grants
       WHERE user_id=? AND revoked_at IS NULL AND starts_at<=? AND expires_at>?""",
    (uid, NOW, NOW),
).fetchall()
running = c.execute(
    "SELECT name, runtime_state FROM broadcasts WHERE user_id=? AND desired_state='running'", (uid,)
).fetchall()

print(f"== {u['email']}")
print(f"  요금제: {u['plan_id']}   이용권 상태: {sub['status'] if sub else '-'}")
if bill:
    print(
        f"  정기결제: {bill['plan_id']} {bill['amount_krw']:,}원 상태={bill['status']}"
        f"  마지막결제={bill['last_paid_at']}  기간끝={bill['current_period_end']}"
    )
else:
    print("  정기결제 기록: 없음")
print(f"  관리자 이용권: {len(grants)}개" + (" ← 이것도 이용권을 줍니다. 관리자 화면에서 따로 회수하세요" if grants else ""))
print(f"  송출하려는 방송: {len(running)}개" + "".join(f"\n    - {r['name']} ({r['runtime_state']})" for r in running))

if u["plan_id"] == "none" and (not bill or bill["status"] != "active"):
    print("\n이미 회수된 상태입니다. 바꿀 것이 없습니다.")
    sys.exit(0)

if not apply:
    print("\n미리보기입니다. 실제로 회수하려면 같은 명령 끝에 --yes 를 붙이세요.")
    sys.exit(0)

stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
backup = f"{db_path}.bak-{stamp}"
with sqlite3.connect(backup) as b:
    c.backup(b)
print(f"\n백업: {backup}")

before = {"plan_id": u["plan_id"], "subscription": sub["status"] if sub else None,
          "billing_status": bill["status"] if bill else None}
with c:
    if bill and bill["status"] == "active":
        c.execute(
            "UPDATE billing_subscriptions SET status='payment_failed', updated_at=datetime('now') WHERE id=?",
            (bill["id"],),
        )
    c.execute("UPDATE users SET plan_id='none' WHERE id=?", (uid,))
    c.execute(
        """INSERT INTO subscriptions (user_id, plan_id, status) VALUES (?, 'none', 'unsubscribed')
           ON CONFLICT(user_id) DO UPDATE SET plan_id='none', status='unsubscribed', updated_at=datetime('now')""",
        (uid,),
    )
    after = {"plan_id": "none", "subscription": "unsubscribed",
             "billing_status": "payment_failed" if bill and bill["status"] == "active" else before["billing_status"]}
    c.execute(
        """INSERT INTO admin_audit (admin_id, admin_email, action, target_type, target_id, before, after, note)
           VALUES ('cli', 'operator', 'billing.revoke_unpaid', 'user', ?, ?, ?, ?)""",
        (uid, json.dumps(before), json.dumps(after), "요금 미납으로 이용권 회수 (scripts/revoke-unpaid.py)"),
    )
print("회수 완료: 요금제 none, 정기결제 payment_failed")
if running:
    print("송출 중인 방송은 서버가 1분 안에 끕니다.")
