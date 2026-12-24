#!/usr/bin/env python3
"""Monthly revenue from PayApp notifications. Read-only.

    맥에서:  ssh root@서버 'python3 - [DB경로] [시작월]' < scripts/monthly-revenue.py
    예:      ... 'python3 - /mnt/HC_Volume_107274382/louver-data/cloud.db 2026-07'

Counts by the month the money moved, in Korean time:
  * 결제     pay_state 4, the month of the payment
  * 취소     pay_state 9/64 (approval cancelled), the month of the cancel,
             for the original payment's amount
  * 부분취소 pay_state 70/71, the month of the refund, for its amount
  * 확인필요 any other state that carries an amount (e.g. 99): listed apart,
             not counted, because PayApp did not say it was paid

Operator accounts in EXCLUDE are left out (test payments).
"""
import sqlite3
import sys
from collections import defaultdict
from datetime import datetime, timedelta

DB = sys.argv[1] if len(sys.argv) > 1 else "/mnt/HC_Volume_107274382/louver-data/cloud.db"
START = sys.argv[2] if len(sys.argv) > 2 else "2026-07"
EXCLUDE = {"louverabe@gmail.com"}

PAID = {"4"}
CANCEL = {"9", "64"}
PARTIAL = {"70", "71"}

con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
con.row_factory = sqlite3.Row
rows = con.execute(
    """SELECT e.provider_event_key AS k, e.pay_state AS st, e.amount_krw AS amt,
              e.pay_date AS pay_date, e.processed_at AS at,
              COALESCE(p.label, b.plan_id, '?') AS plan, u.email AS email
       FROM billing_events e
       LEFT JOIN billing_subscriptions b ON b.id = e.billing_id
       LEFT JOIN plans p ON p.id = b.plan_id
       LEFT JOIN users u ON u.id = e.user_id
       WHERE e.provider = 'payapp'
       ORDER BY e.processed_at"""
).fetchall()


def month_of(r):
    """KST month: PayApp's pay_date is already KST; processed_at is UTC."""
    d = (r["pay_date"] or "").strip()
    if r["st"] in PAID and len(d) >= 7 and d[:4].isdigit():
        return d[:7]
    try:
        t = datetime.strptime(r["at"][:19], "%Y-%m-%d %H:%M:%S") + timedelta(hours=9)
        return t.strftime("%Y-%m")
    except (TypeError, ValueError):
        return "????-??"


paid_amount = {}  # mul_no -> original amount, for full cancels
gross = defaultdict(int)
count = defaultdict(int)
refund = defaultdict(int)
refund_n = defaultdict(int)
by_plan = defaultdict(lambda: defaultdict(int))
payers = defaultdict(set)
suspects = []
excluded = 0

for r in rows:
    if (r["email"] or "").lower() in EXCLUDE:
        excluded += 1
        continue
    mul_no = r["k"].split(":")[0]
    m = month_of(r)
    amt = int(r["amt"] or 0)
    if r["st"] in PAID:
        paid_amount[mul_no] = amt
        if m < START:
            continue
        gross[m] += amt
        count[m] += 1
        by_plan[m][r["plan"]] += amt
        payers[m].add(r["email"] or mul_no)
    elif r["st"] in CANCEL or r["st"] in PARTIAL:
        if m < START:
            continue
        back = paid_amount.get(mul_no, amt) if r["st"] in CANCEL else amt
        refund[m] += back
        refund_n[m] += 1
    elif amt > 0 and m >= START:
        suspects.append((m, r["st"], amt, r["email"] or "?", r["plan"]))

months = sorted(set(gross) | set(refund))
if not months:
    print(f"{START} 이후 결제 기록이 없습니다.")
    sys.exit(0)

w = lambda n: f"{n:>12,}"  # noqa: E731
print(f"\n월별 매출 (PayApp, KST, {START}~)  — 제외 계정 {len(EXCLUDE)}개, 제외 알림 {excluded}건\n")
print(f"{'월':<8}{'결제건':>6}{'결제자':>6}{'총결제':>13}{'취소/환불':>13}{'순매출':>13}")
print("-" * 62)
tg = tr = tc = 0
for m in months:
    net = gross[m] - refund[m]
    tg += gross[m]
    tr += refund[m]
    tc += count[m]
    print(f"{m:<8}{count[m]:>6}{len(payers[m]):>6}{w(gross[m])} {w(-refund[m]) if refund[m] else w(0)} {w(net)}")
print("-" * 62)
print(f"{'합계':<7}{tc:>6}{'':>6}{w(tg)} {w(-tr) if tr else w(0)} {w(tg - tr)}")

print("\n요금제별 총결제")
plans = sorted({p for m in months for p in by_plan[m]})
print(f"{'월':<8}" + "".join(f"{p[:12]:>14}" for p in plans))
for m in months:
    print(f"{m:<8}" + "".join(f"{by_plan[m].get(p, 0):>14,}" for p in plans))

if suspects:
    print("\n확인 필요 (결제 완료로 오지 않은 알림, 합계에 안 넣음)")
    for m, st, amt, email, plan in suspects:
        print(f"  {m}  pay_state={st}  {amt:,}원  {plan}  {email}")
print()
