#!/usr/bin/env bash
# Start the reference implementation, seed a presenter catalogue, and run the
# Ataraxia conformance suites against it over HTTP.
#
# The suites import nothing from this repository. Their fixture settings arrive
# through the environment, so they can target an implementation in any language.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# ATARAXIA_TESTS wins if set. Otherwise prefer a sibling ataraxia checkout
# beside this repository's parent (the side-by-side layout the top-level
# README asks for), and fall back to the old hard-coded home path so a
# checkout at ~/Documents/GitHub keeps working unset.
if [ -n "${ATARAXIA_TESTS:-}" ]; then
  TESTS="$ATARAXIA_TESTS"
elif [ -d "$HERE/../../ataraxia/tests" ]; then
  TESTS="$(cd "$HERE/../../ataraxia/tests" && pwd)"
else
  TESTS="$HOME/Documents/GitHub/ataraxia/tests"
fi
PORT="${PORT:-8788}"
if [[ ! "$PORT" =~ ^[1-9][0-9]{0,4}$ ]] || (( PORT > 65235 )); then
  echo "PORT must be between 1 and 65235" >&2
  exit 1
fi
BASE="http://localhost:${PORT}"
REFERENCE_TOKEN="$(openssl rand -hex 32)"

# Four servers listen, on PORT and the next three hundreds. A stray listener on
# a side port answers the role-split probes instead of this run's server, which
# turns them red or, worse, passes them against the wrong role.
for offset in 0 100 200 300; do
  if lsof -ti ":$((PORT + offset))" >/dev/null 2>&1; then
    echo "port $((PORT + offset)) is already in use; a previous run is still listening" >&2
    echo "stop it, or set PORT to a free one" >&2
    exit 1
  fi
done

if [ ! -d "$TESTS" ]; then
  echo "conformance suites not found at $TESTS" >&2
  echo "set ATARAXIA_TESTS to the tests directory of the ataraxia repository" >&2
  exit 1
fi

# These PIDs belong to this run. An unrelated listener may have reused a port.
run_dir="$(mktemp -d "${TMPDIR:-/tmp}/valence-conformance.XXXXXXXX")"
children=()
cleanup() {
  local pid
  jobs -p > "$run_dir/jobs"
  for pid in "${children[@]-}"; do
    # Bash's job table identifies children that still belong to this shell.
    if [[ -n "$pid" ]] && grep -Fqx "$pid" "$run_dir/jobs"; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  for pid in "${children[@]-}"; do
    if [[ -n "$pid" ]]; then wait "$pid" 2>/dev/null || true; fi
  done
  rm -f "$run_dir/jobs" "$run_dir/combined.log" "$run_dir/second.log" "$run_dir/engine.log" "$run_dir/hub.log"
  rmdir "$run_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap 'exit 141' PIPE

cd "$HERE"
env -i PATH="$PATH" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" PORT="$PORT" VALENCE_RECOVERY_GRACE_DAYS=0 VALENCE_RP_ID=conformance.example VALENCE_EXPLORATION_RATE="${VALENCE_EXPLORATION_RATE:-0.2}" \
  bun --no-env-file src/server.ts > "$run_dir/combined.log" 2>&1 &
SERVER_PID=$!
children+=("$SERVER_PID")

# A second host, so `exit/` has somewhere to move a node to. Clause 61 says a
# member can move an entire node, and a suite with one host can only check that
# a file was produced.
SECOND_PORT=$((PORT + 100))
SECOND="http://localhost:${SECOND_PORT}"
# §16.1, question 58. The second host asserts for a relying party of its own,
# so a mandate version signed for the first does not verify there, which is
# what a move makes a household do again.
SECOND_RP_ID="second.conformance.example"
env -i PATH="$PATH" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" PORT="$SECOND_PORT" VALENCE_RECOVERY_GRACE_DAYS=0 VALENCE_RP_ID="$SECOND_RP_ID" VALENCE_EXPLORATION_RATE="${VALENCE_EXPLORATION_RATE:-0.2}" \
  bun --no-env-file src/server.ts > "$run_dir/second.log" 2>&1 &
SECOND_PID=$!
children+=("$SECOND_PID")

# §13.1. Two more servers, each presenting one role, so the suites can ask what
# a hub alone and an engine alone answer for. Without them the split is real in
# the code and invisible to a probe, which is the state the split exists to
# leave behind.
ENGINE_ONLY_PORT=$((PORT + 200))
ENGINE_ONLY="http://localhost:${ENGINE_ONLY_PORT}"
HUB_ONLY_PORT=$((PORT + 300))
HUB_ONLY="http://localhost:${HUB_ONLY_PORT}"

# §16.3, question 67. The hub takes a settlement or offer report only from the
# engine, which proves it with a credential both processes are given. A fresh
# one per run, so no probe can have learned it.
REPORT_TOKEN="$(openssl rand -hex 32)"

# The engine-only process holds no mandates and is told where the hub is, which
# is §13.1's interface: it asks over the endpoints rather than reading a store
# it does not own. The URL is known before either starts, and the engine only
# calls it when an offer needs a protection, so the order of these two lines
# does not matter.
env -i PATH="$PATH" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" PORT="$ENGINE_ONLY_PORT" VALENCE_ROLES=engine VALENCE_HUB_URL="$HUB_ONLY" VALENCE_ENGINE_REPORT_TOKEN="$REPORT_TOKEN" VALENCE_RECOVERY_GRACE_DAYS=0 VALENCE_RP_ID=conformance.example VALENCE_EXPLORATION_RATE="${VALENCE_EXPLORATION_RATE:-0.2}" \
  bun --no-env-file src/server.ts > "$run_dir/engine.log" 2>&1 &
ENGINE_ONLY_PID=$!
children+=("$ENGINE_ONLY_PID")

env -i PATH="$PATH" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" PORT="$HUB_ONLY_PORT" VALENCE_ROLES=hub VALENCE_ENGINE_REPORT_TOKEN="$REPORT_TOKEN" VALENCE_RECOVERY_GRACE_DAYS=0 VALENCE_RP_ID=conformance.example VALENCE_EXPLORATION_RATE="${VALENCE_EXPLORATION_RATE:-0.2}" \
  bun --no-env-file src/server.ts > "$run_dir/hub.log" 2>&1 &
HUB_ONLY_PID=$!
children+=("$HUB_ONLY_PID")
ready() {
  local pid="$1" port="$2" log="$3" attempt
  for ((attempt=0; attempt<50; attempt++)); do
    kill -0 "$pid" 2>/dev/null || return 1
    if grep -Fqx "valence-engine listening on http://127.0.0.1:$port" "$log"; then return 0; fi
    sleep 0.1
  done
  echo "Fixture child did not bind port $port" >&2
  return 1
}
ready "$SERVER_PID" "$PORT" "$run_dir/combined.log"
ready "$SECOND_PID" "$SECOND_PORT" "$run_dir/second.log"
ready "$ENGINE_ONLY_PID" "$ENGINE_ONLY_PORT" "$run_dir/engine.log"
ready "$HUB_ONLY_PID" "$HUB_ONLY_PORT" "$run_dir/hub.log"

SEED_OUT="$(env -i PATH="$PATH" BASE="$BASE" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" VALENCE_CONFORMANCE_ORIGINS="$BASE" bun --no-env-file --preload ./scripts/conformance-auth.ts scripts/seed.ts)"
EDGE="$(printf '%s\n' "$SEED_OUT" | sed -n 1p)"
MANDATE_KEY="$(printf '%s\n' "$SEED_OUT" | sed -n 2p)"
SEED_KEYS="$(printf '%s\n' "$SEED_OUT" | sed -n 3p)"
UNATTESTED_EDGE="$(printf '%s\n' "$SEED_OUT" | sed -n 4p)"
MANDATE_STATE="$(printf '%s\n' "$SEED_OUT" | sed -n 5p)"
DISCLOSURE_JSON="$(printf '%s\n' "$SEED_OUT" | sed -n 6p)"
UNDISCLOSED_PRODUCT="$(printf '%s\n' "$SEED_OUT" | sed -n 7p)"
UNDISCLOSED_CONFIG="$(printf '%s\n' "$SEED_OUT" | sed -n 8p)"
DISCLOSURE_PRODUCT_JSON="$(printf '%s\n' "$SEED_OUT" | sed -n 9p)"
# §13.2, question 55. The household and its mandate are the names the seed's
# key has, so the suite is told them rather than carrying literals of its own.
SEED_HOUSEHOLD="$(printf '%s\n' "$SEED_OUT" | sed -n 10p)"
SEED_MANDATE="$(printf '%s\n' "$SEED_OUT" | sed -n 11p)"
SEED_MERCHANT_KEY="$(printf '%s\n' "$SEED_OUT" | sed -n 12p)"
# D-1. A catalogue version and product carrying a display name/variant, and
# the status a tampered revision 3 publication got back: deployment plumbing
# the suite cannot perform itself, since it holds no presenter key.
NAMED_CONFIG_VERSION="$(printf '%s\n' "$SEED_OUT" | sed -n 13p)"
NAMED_PRODUCT="$(printf '%s\n' "$SEED_OUT" | sed -n 14p)"
CATALOGUE_TAMPER_STATUS="$(printf '%s\n' "$SEED_OUT" | sed -n 15p)"
# The receiving host needs the same catalogue, or an imported offer names a
# config version it has never seen.
# The same keys on the second host, or nothing that moved there would verify.
env -i PATH="$PATH" SEED_KEYS="$SEED_KEYS" VALENCE_RP_ID="$SECOND_RP_ID" BASE="$SECOND" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" VALENCE_CONFORMANCE_ORIGINS="$SECOND" bun --no-env-file --preload ./scripts/conformance-auth.ts scripts/seed.ts > /dev/null
# §13.1. The role-split pair is seeded as one implementation across two
# parties: the presenter's writes go to the engine, the person's to the hub.
# Without this the roles suite can only ask who answers, never whether the
# answer has anything behind it.
env -i PATH="$PATH" SEED_KEYS="$SEED_KEYS" BASE="$ENGINE_ONLY" HUB_BASE="$HUB_ONLY" VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" VALENCE_CONFORMANCE_ORIGINS="$ENGINE_ONLY,$HUB_ONLY" bun --no-env-file --preload ./scripts/conformance-auth.ts scripts/seed.ts > /dev/null \
  || echo "the role-split pair could not be seeded; roles/ will say so" >&2

cd "$TESTS"
read -r -a suites <<< "${SUITES:-absence floor silence lineage opacity binding machine exit approval permissions registry roles merchant-exit disclosure}"
env -i PATH="$PATH" \
VALENCE_BASE_URL="$BASE" \
VALENCE_DISPOSABLE_FIXTURES=1 \
VALENCE_REFERENCE_TOKEN="$REFERENCE_TOKEN" \
VALENCE_CONFORMANCE_ORIGINS="$BASE,$SECOND,$ENGINE_ONLY,$HUB_ONLY" \
VALENCE_CONFIG_VERSION="cfg-conformance" \
VALENCE_FIXTURE_PRESENTER="reference-merchant" \
VALENCE_HOUSEHOLD="$SEED_HOUSEHOLD" \
VALENCE_MANDATE="$SEED_MANDATE" \
VALENCE_MANDATE_KEY="$MANDATE_KEY" \
VALENCE_MERCHANT_KEY="$SEED_MERCHANT_KEY" \
VALENCE_PRODUCTS="tea-a,tea-b,coffee-a,miso-a,nori-a" \
VALENCE_EXPLORATION_RATE="${VALENCE_EXPLORATION_RATE:-0.2}" \
VALENCE_LINEAGE_EDGE="$EDGE" \
VALENCE_UNATTESTED_EDGE="$UNATTESTED_EDGE" \
VALENCE_MANDATE_STATE="$MANDATE_STATE" \
VALENCE_PRICES='{"tea-a":1200,"tea-b":900,"coffee-a":1500,"miso-a":700,"nori-a":1100}' \
VALENCE_MAKERS='{"tea-a":"made-by-tea","tea-b":"made-by-tea","coffee-a":"made-by-coffee","miso-a":"made-by-miso","nori-a":"made-by-nori"}' \
VALENCE_PRODUCT_UNDISCLOSED="$UNDISCLOSED_PRODUCT" \
VALENCE_CONFIG_VERSION_UNDISCLOSED="$UNDISCLOSED_CONFIG" \
VALENCE_DISCLOSURE="$DISCLOSURE_JSON" \
VALENCE_DISCLOSURE_PRODUCT="$DISCLOSURE_PRODUCT_JSON" \
VALENCE_BINDINGS="digital,physical" \
VALENCE_RECOVERY_GRACE_DAYS="0" \
VALENCE_RP_ID="conformance.example" \
VALENCE_SECOND_HOST_URL="$SECOND" \
VALENCE_SECOND_RP_ID="$SECOND_RP_ID" \
VALENCE_ENGINE_ONLY_URL="$ENGINE_ONLY" \
VALENCE_HUB_ONLY_URL="$HUB_ONLY" \
VALENCE_CONFIG_VERSION_LATER="cfg-conformance-v2" \
VALENCE_CONFIG_VERSION_NARROW="cfg-conformance-narrow" \
VALENCE_CONFIG_VERSION_UNROOTED="cfg-other-merchant" \
VALENCE_PRODUCTS_UNROOTED="salt-a,salt-b" \
VALENCE_PRICES_LATER='{"tea-a":9900,"tea-b":900,"coffee-a":1500,"miso-a":700,"nori-a":1100}' \
VALENCE_CONFIG_VERSION_NAMED="$NAMED_CONFIG_VERSION" \
VALENCE_PRODUCT_NAMED="$NAMED_PRODUCT" \
VALENCE_CATALOGUE_TAMPER_STATUS="$CATALOGUE_TAMPER_STATUS" \
  bun --no-env-file test --preload "$HERE/scripts/conformance-auth.ts" "${suites[@]}"
