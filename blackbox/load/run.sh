#!/usr/bin/env bash
# Run the purchase-flow load test at N flows/second.
#
#   ./load/run.sh 60             # 60 purchase flows/s for 3m against the k8s ingress
#   ./load/run.sh 250 1m         # 250 flows/s for 1 minute
#   TARGET=compose ./load/run.sh 60
#
# A "flow" is a whole purchase journey (order -> pay -> poll until settled),
# not one HTTP request — each flow is 4-20+ requests depending on how slow
# settlement gets, so req/s is an OUTPUT of the test, never an input.
set -euo pipefail
cd "$(dirname "$0")/.."

RATE=${1:-60}
DURATION=${2:-3m}
TARGET=${TARGET:-k8s}

case "$TARGET" in
  k8s)     BASE_URL=${BASE_URL:-http://localhost/api} ;;
  compose) BASE_URL=${BASE_URL:-http://localhost:8080/api} ;;
  *)       BASE_URL=${BASE_URL:-$TARGET} ;;   # or pass a URL directly
esac

if ! command -v k6 >/dev/null 2>&1; then
  echo "k6 not installed. brew install k6" >&2
  exit 1
fi

if ! curl -sf -o /dev/null --max-time 10 "${BASE_URL}/products"; then
  echo "Cannot reach ${BASE_URL}/products — is the stack up?" >&2
  echo "  k8s:     kubectl --context kind-blackbox-app -n blackbox get pods" >&2
  echo "  compose: docker compose ps" >&2
  exit 1
fi

STAMP=$(date +%Y%m%d-%H%M%S)
OUT="load/results/${STAMP}-rate${RATE}.log"
mkdir -p load/results

echo "flows/s : ${RATE}"
echo "duration: ${DURATION}"
echo "target  : ${BASE_URL}"
echo "log     : ${OUT}"
echo

# RATE switches order-flow.js to its open model (constant-arrival-rate): flows
# start on schedule no matter how slow the system gets, which is what real users
# do. Duration goes through as FLOW_DURATION, deliberately not K6_DURATION —
# k6 reads every K6_* var as a CLI option, and K6_DURATION would silently drop
# it into simple 1-VU mode and ignore the scenario entirely.
BASE_URL="$BASE_URL" RATE="$RATE" FLOW_DURATION="$DURATION" \
  k6 run --summary-trend-stats "avg,med,p(90),p(95),max" load/order-flow.js 2>&1 | tee "$OUT"

echo
echo "--- headline ---"
grep -E "http_reqs\.|http_req_failed\.|order_settlement_ms\.|settlement_failure\.|dropped_iter" "$OUT" || true
echo
echo "Watch while it runs:  Grafana -> Blackbox -> 'Outbox health' and 'Infra health & scaling'"
echo "Full log: ${OUT}"
