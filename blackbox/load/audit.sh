#!/usr/bin/env bash
# Post-load-test consistency audit: the DB invariants that are the REAL
# pass/fail criteria for the outbox/inbox design. These used to live as
# copy-paste psql in docs/running.md; a human forgetting to run them is not
# a strategy, so this script runs them and exits nonzero on any violation.
#
#   ./blackbox/load/audit.sh                    # k8s (kubectl exec into db pods)
#   TARGET=compose ./blackbox/load/audit.sh     # docker compose
#   SINCE="2026-08-07 10:00:00+00" ./...        # scope invariants to rows
#                                               # created after a timestamp
#                                               # (default: 1 day — one bad
#                                               # historical run shouldn't
#                                               # poison every future audit)
#
# Invariants:
#   1. every settled `paid` order has exactly one `succeeded` payment
#      (scoped to rows older than a 2-minute settling window: the worker
#      PATCHes the order `paid` BEFORE flipping the payment `succeeded`,
#      so in-flight settlements legitimately disagree for a few seconds)
#   2. no succeeded payment has amount_cents = 0 (the double-charge bug's shape)
#   3. no order has more than one non-failed payment (duplicate-payment race)
#   4. dead-letter queues hold no unhandled jobs
#      (state='created' — the shipped DLQ dashboard counts all-time rows
#      including handled ones; this audit deliberately counts only what
#      still needs attention)
#   5. no order is stuck `pending` with a `succeeded` payment >5min old
#      (settled money, unflipped order = lost inbox delivery)
set -euo pipefail
cd "$(dirname "$0")/.."   # docker compose resolves its file from CWD

TARGET="${TARGET:-k8s}"
SINCE="${SINCE:-$(date -u -d '1 day ago' '+%Y-%m-%d %H:%M:%S+00' 2>/dev/null || date -u -v-1d '+%Y-%m-%d %H:%M:%S+00')}"
SETTLING="2 minutes"

psql_order() {
  if [ "$TARGET" = "compose" ]; then
    docker compose exec -T order-db psql -U order_user -d order_db -tA -c "$1"
  else
    kubectl -n blackbox exec order-db-0 -- psql -U order_user -d order_db -tA -c "$1"
  fi
}
psql_payment() {
  if [ "$TARGET" = "compose" ]; then
    docker compose exec -T payment-db psql -U payment -d payment_db -tA -c "$1"
  else
    kubectl -n blackbox exec payment-db-0 -- psql -U payment -d payment_db -tA -c "$1"
  fi
}

fail=0
note() { printf '%-58s %s\n' "$1" "$2"; }
violated() { fail=1; note "$1" "VIOLATED ($2)"; }
ok() { note "$1" "ok ($2)"; }

echo "audit window: rows created after $SINCE (SINCE=...), settling window: $SETTLING"

paid_orders=$(psql_order "SELECT count(*) FROM orders WHERE status='paid'
  AND created_at > '$SINCE' AND created_at < now() - interval '$SETTLING'")
succeeded_payments=$(psql_payment "SELECT count(*) FROM payments WHERE status='succeeded'
  AND created_at > '$SINCE' AND created_at < now() - interval '$SETTLING'")
if [ "$paid_orders" = "$succeeded_payments" ]; then
  ok "1. paid orders == succeeded payments (settled rows)" "$paid_orders == $succeeded_payments"
else
  violated "1. paid orders == succeeded payments (settled rows)" "$paid_orders != $succeeded_payments"
fi

zero_amount=$(psql_payment "SELECT count(*) FROM payments WHERE status='succeeded'
  AND amount_cents=0 AND created_at > '$SINCE'")
[ "$zero_amount" = "0" ] && ok "2. zero-amount succeeded payments" "0" \
  || violated "2. zero-amount succeeded payments" "$zero_amount"

dup_payments=$(psql_payment "SELECT count(*) FROM (
  SELECT order_id FROM payments WHERE status<>'failed' AND created_at > '$SINCE'
  GROUP BY order_id HAVING count(*)>1) d")
[ "$dup_payments" = "0" ] && ok "3. orders with duplicate non-failed payments" "0" \
  || violated "3. orders with duplicate non-failed payments" "$dup_payments"

dlq_order=$(psql_order "SELECT count(*) FROM pgboss.job WHERE name LIKE '%-dlq' AND state='created'")
dlq_payment=$(psql_payment "SELECT count(*) FROM pgboss.job WHERE name LIKE '%-dlq' AND state='created'")
dlq=$((dlq_order + dlq_payment))
[ "$dlq" = "0" ] && ok "4. unhandled dead-lettered jobs" "0" \
  || violated "4. unhandled dead-lettered jobs" "$dlq (order-db: $dlq_order, payment-db: $dlq_payment)"

# Orders whose payment succeeded but that never flipped: compare sets across
# DBs (no cross-db FK, so do it in shell).
stuck_paid_ids=$(psql_payment "SELECT order_id FROM payments WHERE status='succeeded'
  AND created_at > '$SINCE' AND created_at < now() - interval '5 minutes'" | sort)
if [ -n "$stuck_paid_ids" ]; then
  unflipped=$(psql_order "SELECT count(*) FROM orders WHERE status='pending'
    AND id IN ($(echo "$stuck_paid_ids" | paste -sd, -))")
else
  unflipped=0
fi
[ "$unflipped" = "0" ] && ok "5. settled-but-unflipped orders (>5min)" "0" \
  || violated "5. settled-but-unflipped orders (>5min)" "$unflipped"

# Informational, not a failure: retry pressure says how hard the outbox worked.
retries_order=$(psql_order "SELECT count(*) FROM pgboss.job WHERE retry_count > 0")
retries_payment=$(psql_payment "SELECT count(*) FROM pgboss.job WHERE retry_count > 0")
note "   (info) jobs that needed a retry" "$((retries_order + retries_payment)) (order-db: $retries_order, payment-db: $retries_payment)"

exit $fail
