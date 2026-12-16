#!/usr/bin/env bash
# Runs the booking API and a MongoDB in a local kind cluster and exercises the
# health, auth, car, booking and webhook endpoints through a port-forward.
#
#   ./k8s/kind-smoke.sh          # create cluster, test, delete cluster
#   KEEP=1 ./k8s/kind-smoke.sh   # leave the cluster running afterwards
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLUSTER="${CLUSTER:-rent-roll}"
IMAGE="rent-roll-booking-api:dev"
PORT="${PORT:-18080}"
NS=rent-roll

cleanup() {
  [[ -n "${PF_PID:-}" ]] && kill "$PF_PID" 2>/dev/null || true
  if [[ -z "${KEEP:-}" ]]; then kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
check() { # check <description> <expected> <actual>
  if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1 (expected $2, got $3)"; exit 1; fi
}

step "build image"
docker build -q -t "$IMAGE" "$ROOT/Server"

step "create kind cluster"
kind get clusters | grep -qx "$CLUSTER" || kind create cluster --name "$CLUSTER" --wait 120s
kind load docker-image "$IMAGE" --name "$CLUSTER"

step "apply manifests"
kubectl apply -k "$ROOT/k8s/overlays/kind"
kubectl -n "$NS" rollout status deploy/mongo --timeout=180s
kubectl -n "$NS" rollout status deploy/booking-api --timeout=180s
kubectl -n "$NS" get pods -o wide

kubectl -n "$NS" port-forward svc/booking-api "$PORT:80" >/dev/null 2>&1 &
PF_PID=$!
for _ in $(seq 1 30); do curl -sf "localhost:$PORT/healthz" >/dev/null && break; sleep 1; done
API="http://localhost:$PORT"
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);console.log(process.argv[1].split(".").reduce((o,k)=>o?.[k],v))})' "$1"; }

step "health"
check "GET /healthz" 200 "$(curl -s -o /dev/null -w '%{http_code}' "$API/healthz")"
check "GET /readyz" 200 "$(curl -s -o /dev/null -w '%{http_code}' "$API/readyz")"

step "auth"
check "register user" 201 "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"username":"kind","email":"kind@example.com","password":"kind-password","phone":"000000000000"}' "$API/api/users/register")"
kubectl -n "$NS" exec deploy/mongo -- mongosh --quiet rentroll --eval 'db.users.updateOne({email:"kind@example.com"},{$set:{admin:true}}).modifiedCount' >/dev/null
TOKEN=$(curl -s -H 'Content-Type: application/json' -d '{"email":"kind@example.com","password":"kind-password"}' "$API/api/users/login" | json token)
[[ -n "$TOKEN" && "$TOKEN" != "undefined" ]] && echo "ok   login returned a session token"

step "cars and bookings"
check "add car (admin)" 200 "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Kind Civic","image":"https://example.com/civic.png","capacity":4,"fuelType":"Petrol","rentPerHour":20}' "$API/api/cars/addcar")"
CAR=$(curl -s "$API/api/cars/getallcars" | json 0._id)
BOOK=$(curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"car\":\"$CAR\",\"bookedTimeSlots\":{\"from\":\"2026-12-20 10:00\",\"to\":\"2026-12-20 12:00\"},\"totalMins\":120,\"totalAmount\":40}" \
  "$API/api/bookings/bookcar")
BOOKING_ID=$(echo "$BOOK" | json bookingId)
check "book car (demo payments)" confirmed "$(echo "$BOOK" | json status)"
check "booking listed" 1 "$(curl -s -H "Authorization: Bearer $TOKEN" "$API/api/bookings/getallbookings" | json length)"
check "GET booking by id" confirmed "$(curl -s -H "Authorization: Bearer $TOKEN" "$API/api/bookings/$BOOKING_ID" | json status)"
check "car slot held" 1 "$(curl -s "$API/api/cars/getallcars" | json 0.bookedTimeSlots.length)"

step "stripe webhook signature check inside the cluster"
EVENT='{"id":"evt_kind_1","object":"event","type":"customer.created","data":{"object":{"id":"cus_kind","object":"customer"}}}'
SIG=$(cd "$ROOT/Server" && node -e 'console.log(require("stripe").webhooks.generateTestHeaderString({payload:process.argv[1],secret:"whsec_kind_local_test_secret"}))' "$EVENT")
check "signed event accepted" 200 "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H "Stripe-Signature: $SIG" -d "$EVENT" "$API/webhooks/stripe")"
check "same event again flagged duplicate" true "$(curl -s -H 'Content-Type: application/json' -H "Stripe-Signature: $SIG" -d "$EVENT" "$API/webhooks/stripe" | json duplicate)"
check "unsigned event rejected" 400 "$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d "$EVENT" "$API/webhooks/stripe")"

step "EMF metric lines in the pod log"
kubectl -n "$NS" logs deploy/booking-api | grep '"_aws"' | head -n 3
check "BookingsCreated emitted" 1 "$(kubectl -n "$NS" logs deploy/booking-api | grep -c '"BookingsCreated"')"

echo
echo "kind smoke test passed"
