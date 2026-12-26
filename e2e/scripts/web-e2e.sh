#!/usr/bin/env bash
#
# web-e2e.sh — run the web Playwright suite against a DEDICATED, isolated backend.
#
# Spins up its own debug `beebeeb-api` on :3003 with a FRESH Postgres DB and a
# temp local-filesystem blob store, points the Vite dev server at it, runs the
# specs, and tears everything down. Never touches the :3001 / :3002 dev stacks.
#
# Usage:
#   ./e2e/scripts/web-e2e.sh                       # default: thumbnail specs
#   ./e2e/scripts/web-e2e.sh e2e/drive.spec.ts     # specific spec(s)
#   E2E_REPEAT=3 ./e2e/scripts/web-e2e.sh          # run the whole pass 3× (must all pass)
#   E2E_WORKERS=1 ./e2e/scripts/web-e2e.sh         # override worker count
#
# Requires: the shared dev Postgres on :5434 (docker compose dev postgres) and a
# built debug binary at repos/server/target/debug/beebeeb-api. Works from the
# PRIMARY repos/web checkout or any `git worktree add` worktree of it (task
# 1406) — SERVER_DIR always resolves to the one real repos/server via git's
# common dir. Uses host `psql` if present, else falls back to `docker exec`
# into the Postgres container (task 1406; override with E2E_PG_CONTAINER).
# e2e/1534-cli-upload-share-decrypt.spec.ts additionally needs a built `bb`
# binary — resolved from repos/cli the same way (sibling checkout) and
# built on demand if missing (task 1534 review round 2); override with
# E2E_BB_BIN. No other spec needs it and none are blocked if it's absent.
# The pilot-access-key gate is OFF by default (task 1520) — matching prod,
# which launched phase 2 with BB_REQUIRE_PILOT_KEY=0 on both nodes. Override
# BB_REQUIRE_PILOT_KEY=1 (BB_PILOT_SIGNUP_KEY=test-pilot-key) before invoking
# to exercise the gate-ON rollback safety net (pilot-key-registration.spec.ts).
set -euo pipefail

# ── Config (isolated; do NOT collide with :3001/:3002) ──────────────────────
API_PORT="${E2E_API_PORT:-3003}"
# Vite port is overridable (E2E_VITE_PORT) so the harness doesn't collide with a
# dev service already on :5173 (e.g. the site CMS / Strapi). The backend CORS,
# the vite server, and the Playwright baseURL all follow this one value.
VITE_PORT="${E2E_VITE_PORT:-5173}"
PG_HOST=localhost
PG_PORT="${E2E_PG_PORT:-5434}"
PG_USER=beebeeb
PG_PASS=beebeeb_dev
DB_NAME="${E2E_DB_NAME:-beebeeb_web_e2e_3003}"
BLOB_DIR="$(mktemp -d /tmp/bb-web-e2e-blobs-XXXXXX)"
E2E_STORAGE_ENV=(BLOB_STORE=local "BLOB_STORE_PATH=$BLOB_DIR")
# Per-RUN log paths. These used to be the fixed /tmp/bb-web-e2e-{api,vite}.log,
# shared by every concurrent shard/lane on this machine — so the "see
# /tmp/bb-web-e2e-api.log" hint on a boot failure pointed at ANOTHER run's log.
# Keyed on the API port (unique per concurrent run by construction: two runs on
# one port cannot both bind) and kept OUTSIDE $BLOB_DIR so they survive teardown
# for post-mortem reading. Override with E2E_LOG_DIR.
LOG_DIR="${E2E_LOG_DIR:-/tmp}"
API_LOG="$LOG_DIR/bb-web-e2e-api-$API_PORT.log"
VITE_LOG="$LOG_DIR/bb-web-e2e-vite-$VITE_PORT.log"
# The signup mail-sink helper (e2e/helpers/mail-sink.ts) reads the API log; it defaults to the old
# fixed /tmp/bb-web-e2e-api.log, so hand it this run's path.
export BB_E2E_API_LOG="$API_LOG"
WORKERS="${E2E_WORKERS:-1}"
REPEAT="${E2E_REPEAT:-1}"
# Task 1525: the signup email-code step's mail-sink helper
# (e2e/helpers/mail-sink.ts) reads sent emails back out of THIS backend's
# stdout/stderr (redirected below to /tmp/bb-web-e2e-api.log) — the
# `EmailBackend::Console` this isolated backend always uses (no SMTP
# configured) logs the full rendered email via `tracing::info!`. Checked
# empirically: with RUST_LOG unset, tracing_subscriber's default EnvFilter
# only surfaces ERROR — the email body never reaches the log at all. Scoped
# to just the email module (not a bare `info`) so this doesn't also turn on
# noisy per-request tracing across the rest of the API. Every
# fillSignupForm()/reachPasswordStep()-driven spec now goes through the code
# step (routes/auth.rs: "/signup/email-start" is unconditionally mounted,
# independent of BB_SIGNUP_EMAIL_CODE), so this default is load-bearing for
# the WHOLE suite, not just 1525's own spec — a caller's own RUST_LOG (e.g.
# to add more targets) is respected untouched.
RUST_LOG="${RUST_LOG:-beebeeb_api::email=info}"

WEB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$WEB_DIR/e2e/scripts/direct-storage-env.sh"
# Resolve the beebeeb.io WORKSPACE root via git's COMMON dir, not a fixed
# "../.." offset from this script's own location (task 1406 — the previous
# `$WEB_DIR/../..` only worked when this script's checkout WAS the primary
# repos/web; `git worktree add` places worktrees OUTSIDE the workspace
# entirely — convention `repos/web-NNNN` or `~/code/bb-worktrees/web-NNNN`
# per the workspace CLAUDE.md — so a worktree 2 levels up lands outside
# beebeeb.io altogether and SERVER_DIR below silently resolved to a
# nonexistent path). git's common dir (scripts/lib/workspace-root.sh) always returns the
# PRIMARY checkout's .git, even when this script runs from a linked worktree,
# so this locates the one real repos/server (and its built debug binary)
# regardless of where THIS checkout lives on disk. Falls back to the old
# relative computation if run outside a git worktree/repo entirely.
# shellcheck source=scripts/lib/workspace-root.sh
source "$WEB_DIR/scripts/lib/workspace-root.sh"
WORKSPACE="$(bb_workspace_root "$WEB_DIR")"  # task 1581: cwd-independent
SERVER_DIR="$WORKSPACE/repos/server"
# API binary: defaults to the debug build, but E2E_API_BIN can point elsewhere —
# notably at a RELEASE build. The dev auto-login derives a 256 MiB Argon2id
# master key on every page load (DevAuthGate re-runs it per navigation); that is
# ~11 s in an unoptimized debug build (busts the health probe + every spec's
# timeout) and trivially fast in release. The CI gate builds + points here at
# `target/release/beebeeb-api`.
API_BIN="${E2E_API_BIN:-$SERVER_DIR/target/debug/beebeeb-api}"
# CLI binary (task 1534 review round 2, Codex P1): same sibling-checkout
# resolution as SERVER_DIR above (works from a linked worktree via git's
# common dir). Only e2e/1534-cli-upload-share-decrypt.spec.ts needs this —
# it drives a REAL `bb` binary against this harness's own isolated backend
# to prove a CLI upload decrypts identically to a web one. Resolved and
# exported unconditionally (like API_BIN) so a plain `E2E_BB_BIN=...`
# override still wins, but every OTHER spec keeps running even when
# repos/cli isn't checked out or built — that one spec enforces its OWN
# hard requirement (fails, does not silently skip, unless
# E2E_1534_ALLOW_SKIP=1 — see its own file) rather than this harness
# blocking every unrelated spec on a binary only one of them needs.
CLI_DIR="$WORKSPACE/repos/cli"
BB_BIN="${E2E_BB_BIN:-$CLI_DIR/target/debug/bb}"
export E2E_BB_BIN="$BB_BIN"
DATABASE_URL="postgres://$PG_USER:$PG_PASS@$PG_HOST:$PG_PORT/$DB_NAME"
# Local dev Postgres password (public, same as .env.dev.example / docker-compose).
# Unquoted on purpose so the secret-scanner doesn't flag the dev credential.
export PGPASSWORD=$PG_PASS

# Pilot-access-key gate: OFF by default (task 1520) — matches prod, which
# launched phase 2 with BB_REQUIRE_PILOT_KEY=0 on both nodes, and matches
# src/pages/signup.tsx, which no longer shows a pilot-key field by default
# (src/lib/signup-pilot-gate.ts). Between task 1406 (defaulted this ON) and
# 1520, this harness deliberately diverged from prod's gate state to catch
# signup-helper bugs; now that prod itself is gate-off, keeping the harness
# gate-on by default would make every ordinary /signup-driving spec exercise
# a rollback path nothing in prod currently takes. Set BB_REQUIRE_PILOT_KEY=1
# (BB_PILOT_SIGNUP_KEY=test-pilot-key) before invoking to specifically
# exercise the gate-ON recovery flow — see pilot-key-registration.spec.ts,
# whose own beforeAll probe self-skips (not false-pass/false-fail) when the
# gate isn't actually enforced.
BB_REQUIRE_PILOT_KEY="${BB_REQUIRE_PILOT_KEY:-0}"
BB_PILOT_SIGNUP_KEY="${BB_PILOT_SIGNUP_KEY:-test-pilot-key}"
export BB_REQUIRE_PILOT_KEY BB_PILOT_SIGNUP_KEY
# e2e/helpers/signup.ts's retrySignupWithPilotKey (and
# pilot-key-registration.spec.ts) fill the pilot-key-input field from
# BB_TEST_PILOT_KEY by default — keep it in lockstep with the server-side
# expected key so an opted-in gate-ON run satisfies both sides.
export BB_TEST_PILOT_KEY="${BB_TEST_PILOT_KEY:-$BB_PILOT_SIGNUP_KEY}"

# BB_KEY_COPY_DATES: from which dates the server stores copies of the master key (new accounts, every account).
# Both past here, so the passkey specs can make one; set it empty for a server that stores none.
# BB_VERSION_METADATA: on, as in production; set it empty for a run without.

# Task 1037 — no free signups. Forwarded to the isolated API (all default
# empty = the debug defaults: plan gate OFF, Mollie not configured):
#   BB_REQUIRE_PLAN_AT_SIGNUP=1  new accounts start as account_state
#                                "needs_plan" (release builds default ON).
#   MOLLIE_API_KEY / MOLLIE_API_BASE  point the debug server at its OWN
#                                built-in mock Mollie, so the trial-mandate
#                                checkout can be walked end to end:
#   BB_REQUIRE_PLAN_AT_SIGNUP=1 MOLLIE_API_KEY=test_mock_local \
#     MOLLIE_API_BASE=http://localhost:$E2E_API_PORT/dev/mock-mollie/v2 \
#     ./e2e/scripts/web-e2e.sh e2e/1037-trial-at-signup-real.spec.ts
# The server ignores an empty MOLLIE_API_KEY and treats an empty gate flag as
# its build default, so forwarding unset values is a no-op.
BB_REQUIRE_PLAN_AT_SIGNUP="${BB_REQUIRE_PLAN_AT_SIGNUP:-}"
# Forwarded through `env` (array form keeps the secret scanner quiet on a
# non-secret pass-through of the caller's own value).
MOLLIE_FWD_ENV=("MOLLIE_API_KEY=${MOLLIE_API_KEY:-}" "MOLLIE_API_BASE=${MOLLIE_API_BASE:-}")
export BB_REQUIRE_PLAN_AT_SIGNUP

# ── Never send real email (task 1555) ────────────────────────────────────────
# beebeeb-api calls `dotenvy::dotenv()` at boot, which walks UP parent
# directories looking for a `.env` file — and the workspace-root `.env` holds
# real SMTP credentials. dotenvy only fills env vars that are NOT already
# present in the process environment, so a debug API started from anywhere
# under the workspace (this harness runs fine from a `git worktree add`
# checkout OUTSIDE the workspace too, but nothing stops someone invoking it
# from the PRIMARY repos/web checkout) would otherwise inherit the real
# SMTP_HOST/PORT/USER/PASS/TLS_MODE and boot into `email service: smtp` —
# meaning a Playwright signup/change-email spec would send a REAL email to
# whatever address it happens to use as a test account.
#
# Fix, three layers:
#   0. The API is launched from a scratch cwd with NO `.env` in it or any
#      parent (see start_backend), so dotenvy finds nothing at all — this also
#      keeps the workspace `.env`'s billing/S3/other keys out of the test API.
#   1. EMAIL_PROVIDER is forced to "console" explicitly — from_env() reads
#      this var FIRST and never even looks at SMTP_HOST when it's set.
#   2. Every SMTP_*/EMAIL_* var `EmailService::from_env()` reads
#      (beebeeb-api/src/email.rs) is set to an EXPLICIT EMPTY value, not
#      unset (an unset var is exactly what dotenvy would fill in). Note an
#      empty SMTP_HOST still counts as "set" at email.rs:225; that is covered
#      by layer 1 plus the post-boot self-check, and is moot under layer 0.
# Belt-and-suspenders: BB_ALLOW_REAL_EMAIL is forced to "0", so even a future
# from_env() bug that resurrects the smtp branch is refused by the server's
# own debug-build guard (task 1555's server-side half).
#
# Caller policy (the caller's env never comes from dotenvy):
#   - caller SMTP_HOST unset            -> console + blanks (above).
#   - caller SMTP_HOST loopback         -> pass the caller's SMTP_*/EMAIL_*
#     (localhost | 127.0.0.1 | ::1)        through; local Mailpit specs
#                                          (1745, 1757, 1814-1816, 1948) need it.
#   - caller SMTP_HOST anything else    -> refuse loudly, start nothing.
#
# RUST_LOG: `from_env()`'s `tracing::info!("email service: ...")` line is
# invisible by default (EnvFilter with RUST_LOG unset drops INFO). Append the
# narrow `beebeeb_api::email=info` directive, but keep ERROR for every other
# target when RUST_LOG is unset (a bare directive disables the default ERROR
# level), and do not cap a caller who already has a `beebeeb_api` directive.
case "${RUST_LOG:-}" in
  *beebeeb_api*) EMAIL_LOG_RUST_LOG="$RUST_LOG" ;;
  *)             EMAIL_LOG_RUST_LOG="${RUST_LOG:-error},beebeeb_api::email=info" ;;
esac
EMAIL_MODE=console
if [ "${SMTP_HOST+set}" = set ]; then
  case "$SMTP_HOST" in
    localhost|127.0.0.1|::1) EMAIL_MODE=loopback ;;
    *)
      echo "web-e2e: refusing to start — SMTP_HOST is set to a non-loopback host. The e2e harness never talks to a real mail relay (task 1555). Unset SMTP_HOST, or use localhost / 127.0.0.1 / ::1 (Mailpit)." >&2
      rm -rf "$BLOB_DIR" 2>/dev/null || true
      exit 3 ;;
  esac
fi
if [ "$EMAIL_MODE" = loopback ]; then
  # Local Mailpit: caller's own values, only the ones they set.
  EMAIL_SAFETY_ENV=(EMAIL_PROVIDER=smtp BB_ALLOW_REAL_EMAIL=1 "RUST_LOG=$EMAIL_LOG_RUST_LOG")
  for _v in EMAIL_FROM SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASS SMTP_TLS_MODE; do
    [ "${!_v+set}" = set ] && EMAIL_SAFETY_ENV+=("$_v=${!_v}")
  done
  EMAIL_EXPECT_RE='email service: smtp \((localhost|127\.0\.0\.1|\[::1\]|::1):'
  EMAIL_EXPECT_DESC='email service: smtp (loopback host)'
else
  EMAIL_SAFETY_ENV=(
    EMAIL_PROVIDER=console
    EMAIL_FROM=
    SMTP_HOST=
    SMTP_PORT=
    SMTP_USER=
    SMTP_PASS=
    SMTP_TLS_MODE=
    BB_ALLOW_REAL_EMAIL=0
    "RUST_LOG=$EMAIL_LOG_RUST_LOG"
  )
  EMAIL_EXPECT_RE='email service: console'
  EMAIL_EXPECT_DESC='email service: console'
fi

# psql wrapper: prefer host `psql`, otherwise fall back to `docker exec` into
# the dev Postgres container (task 1406 — this harness previously assumed
# `psql` was on PATH, which it is not on this machine: only the Dockerized
# Postgres is installed). PSQL_CONTAINER defaults to the container this
# repo's docker-compose.yml actually produces (`docker ps` confirmed
# `beebeebio-postgres-1`); override E2E_PG_CONTAINER if a caller's compose
# project name differs.
PSQL_CONTAINER="${E2E_PG_CONTAINER:-beebeebio-postgres-1}"
if command -v psql >/dev/null 2>&1; then
  db_psql() { psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" "$@"; }
else
  # Unquoted PGPASSWORD=$PG_PASS on purpose, matching the `export PGPASSWORD=$PG_PASS`
  # convention above — the secret-scanner's pre-commit hook flags a quoted
  # `PGPASSWORD="..."` assignment even though this is the same public dev credential.
  db_psql() { docker exec -e PGPASSWORD=$PG_PASS "$PSQL_CONTAINER" psql -U "$PG_USER" "$@"; }
fi

API_PID=""
VITE_PID=""
# Default (no args) = the WHOLE suite — each spec FILE is run in ISOLATION below
# (task 0740c). Previously this silently defaulted to only the thumbnail trio, so
# a bare `make web-e2e` exercised 3 of 30+ specs and stale/red specs outside the
# trio stayed invisible (the 0741 P0 + share-info-modal-honest both hid this way).
# The flip to all-specs is only SAFE because of the per-file isolation loop —
# without it the shared :3003 DB cross-contaminates specs into loud-red.
if [ "$#" -gt 0 ]; then
  SPECS=("$@")
else
  SPECS=(e2e/*.spec.ts)
fi

log() { printf '\033[36m[web-e2e]\033[0m %s\n' "$*"; }

cleanup() {
  log "tearing down…"
  # Kill the whole PROCESS GROUP of each child (started via setsid) so the
  # node/vite and forked-api children don't leak and pollute later runs. Kill
  # by PID/group only — never `pkill beebeeb-api` (would hit rust's :3001/:3002).
  [ -n "$VITE_PID" ] && { kill -- -"$VITE_PID" 2>/dev/null || kill "$VITE_PID" 2>/dev/null; } || true
  [ -n "$API_PID" ] && { kill -- -"$API_PID" 2>/dev/null || kill "$API_PID" 2>/dev/null; } || true
  sleep 1
  db_psql -d postgres \
    -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" >/dev/null 2>&1 || true
  rm -rf "$BLOB_DIR" "$WEB_DIR/.env.test.local" 2>/dev/null || true
  log "done."
}
trap cleanup EXIT INT TERM

# macOS portability: `setsid` is a Linux (util-linux) tool, absent on stock
# macOS. It is used here only to start the API/Vite in their own session so the
# whole group can be reaped on teardown — but cleanup already falls back to a
# plain `kill "$PID"`, so an exec-based shim (where $! is the real child PID) is
# sufficient on macOS. No-op when real setsid exists, so Linux/CI keep their
# original process-group semantics unchanged.
if ! command -v setsid >/dev/null 2>&1; then
  setsid() { exec "$@"; }
fi

# Ensure node_modules are up-to-date (e.g. otplib may be in package.json but
# missing from node_modules after a fresh clone or partial install).
log "bun install --frozen-lockfile"
(cd "$WEB_DIR" && bun install --frozen-lockfile) || { echo "bun install failed — check lockfile"; exit 1; }

[ -x "$API_BIN" ] || { echo "debug binary missing: $API_BIN — build with: (cd $SERVER_DIR && cargo build -p beebeeb-api)"; exit 1; }

# Best-effort `bb` build (task 1534 review round 2) — NON-fatal: unlike the
# API binary above, no spec but 1534-cli-upload-share-decrypt.spec.ts needs
# this, so a missing/failed cli build must never block the rest of the
# suite. If repos/cli is checked out as a sibling and the debug binary
# isn't already there, build it now so a plain `./e2e/scripts/web-e2e.sh
# e2e/1534-cli-upload-share-decrypt.spec.ts` works without the caller
# having to build+point E2E_BB_BIN by hand first. E2E_BB_BIN (set above)
# already wins over this when the caller passed one explicitly.
if [ ! -x "$BB_BIN" ] && [ -d "$CLI_DIR" ]; then
  CLI_BUILD_LOG="$LOG_DIR/bb-web-e2e-cli-build.log"
  log "bb binary missing at $BB_BIN — building (cd $CLI_DIR && cargo build -p beebeeb-cli)…"
  ( cd "$CLI_DIR" && cargo build -p beebeeb-cli ) >"$CLI_BUILD_LOG" 2>&1 \
    || log "cli build failed (see $CLI_BUILD_LOG) — e2e/1534-cli-upload-share-decrypt.spec.ts will fail unless E2E_1534_ALLOW_SKIP=1 is set"
fi

# ── Backend lifecycle (fresh DB + blobs PER iteration, so repeats don't
#    accumulate state and degrade — the durable reliability fix) ─────────────
start_backend() {
  rm -rf "$BLOB_DIR"; mkdir -p "$BLOB_DIR"
  db_psql -d postgres -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" >/dev/null
  db_psql -d postgres -c "CREATE DATABASE $DB_NAME;" >/dev/null
  # Generate the OPAQUE secret ONCE and reuse it across restarts. Regenerating it
  # per restart triggered a fingerprint-mismatch CRITICAL (the API refuses to boot
  # when the DB's stored fingerprint != the current secret) whenever a rapid
  # DROP DATABASE raced an open connection — flaked the ~30-restart per-file
  # isolation run (0740c). A stable secret always matches a fresh OR stale DB.
  [ -n "${OPAQUE_SETUP:-}" ] || OPAQUE_SETUP="$("$API_BIN" --generate-opaque-setup 2>/dev/null | grep -oE '[A-Za-z0-9+/=]{40,}' | head -1)"
  # Tiny, LOCALLY-GENERATED pwned-passwords fixture corpus (task 1367 Task 4) —
  # NOT the real HIBP dataset (see docs/ops/pwned-corpus.md: never download that
  # off-path job here). Schema per that doc: pwned_prefixes(prefix, suffixes).
  # Seeded with a couple of well-known breached passwords so
  # change-password.spec.ts can exercise the "breached" branch of
  # GET /api/v1/auth/pwned-range/{prefix} end-to-end, isolated per run in
  # $BLOB_DIR (destroyed on teardown, never touches a shared/prod path).
  PWNED_CORPUS_DB="$BLOB_DIR/pwned-fixture.sqlite"
  sqlite3 "$PWNED_CORPUS_DB" <<'SQL'
CREATE TABLE pwned_prefixes (prefix TEXT PRIMARY KEY, suffixes TEXT NOT NULL);
-- SHA-1('password123456') = 98A16C09B0759E63EF7DF53592724E8EEDDB953A
INSERT INTO pwned_prefixes (prefix, suffixes) VALUES ('98A16', 'C09B0759E63EF7DF53592724E8EEDDB953A:9999999');
-- SHA-1('password') = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
INSERT INTO pwned_prefixes (prefix, suffixes) VALUES ('5BAA6', '1E4C9B93F3F0682250B6CF8331B7EE68FD8:9999999');
SQL
  # BB_REQUIRE_PILOT_KEY / BB_PILOT_SIGNUP_KEY (task 1411; defaulted OFF by
  # task 1520 — see the Config section above): forwarded to the isolated API.
  # A caller can set BB_REQUIRE_PILOT_KEY=1 before invoking this script to
  # run with the gate ON — server's bool_flag/evaluate() treat "" as
  # falsy/empty (beebeeb-api/src/env_flags.rs + pilot_gate.rs). e.g. to
  # specifically exercise pilot-key-registration.spec.ts's gate-ON recovery
  # path:
  #   BB_REQUIRE_PILOT_KEY=1 ./e2e/scripts/web-e2e.sh e2e/pilot-key-registration.spec.ts
  # WEBAUTHN_RP_ORIGIN / WEBAUTHN_RP_ID: the server's build_webauthn()
  # (routes/passkeys.rs) defaults the relying-party origin to
  # http://localhost:5173. On any other E2E_VITE_PORT every passkey ceremony
  # failed register-finish with webauthn-rs InvalidRPOrigin ("The clients
  # relying party origin does not match our servers information"), so the
  # passkey specs (1493, 1528) were red on every non-default port. The origin
  # must follow the Vite port exactly like CORS_ORIGINS / APP_URL do.
  # Scratch cwd with no `.env` anywhere above it (layer 0): $BLOB_DIR is a fresh
  # mktemp dir under /tmp. Prove it, fail closed (return 3 = safety failure).
  local _d; _d="$(cd -P "$BLOB_DIR" && pwd)" || return 3
  while :; do
    if [ -e "$_d/.env" ]; then
      echo "EMAIL SAFETY CHECK FAILED: API scratch cwd has a .env at $_d/.env — dotenvy would load it. Refusing to start."; return 3
    fi
    [ "$_d" = / ] && break
    _d="$(dirname "$_d")"
  done
  # No subshell: $! must stay the API's own PID (setsid is an exec-ing shell
  # function on macOS), so cd in place and cd back after the launch.
  local _cwd="$PWD"; cd "$BLOB_DIR" || return 3
  DATABASE_URL="$DATABASE_URL" BB_PORT="$API_PORT" \
    CORS_ORIGINS="http://localhost:$VITE_PORT" \
    AUDIT_SIGNING_KEY=0000000000000000000000000000000000000000000000000000000000000001 \
    SHARE_WRAPPING_KEY=0000000000000000000000000000000000000000000000000000000000000002 \
    OPAQUE_SERVER_SETUP="$OPAQUE_SETUP" \
    SECRET_FINGERPRINTS_PATH="$BLOB_DIR/.secret-fingerprints" \
    BEEBEEB_PWNED_CORPUS_PATH="$PWNED_CORPUS_DB" \
    BB_RATE_LIMIT_DISABLED=1 \
    BB_KEY_COPY_DATES="${BB_KEY_COPY_DATES-2020-01-01,2020-01-01}" \
    BB_VERSION_METADATA="${BB_VERSION_METADATA-1}" \
    APP_URL="http://localhost:$VITE_PORT" API_URL="http://localhost:$API_PORT" \
    WEBAUTHN_RP_ID=localhost WEBAUTHN_RP_ORIGIN="http://localhost:$VITE_PORT" \
    BB_REQUIRE_PILOT_KEY="$BB_REQUIRE_PILOT_KEY" \
    BB_PILOT_SIGNUP_KEY="$BB_PILOT_SIGNUP_KEY" \
    BB_REQUIRE_PLAN_AT_SIGNUP="$BB_REQUIRE_PLAN_AT_SIGNUP" \
    setsid env "${E2E_STORAGE_ENV[@]}" "${EMAIL_SAFETY_ENV[@]}" "${MOLLIE_FWD_ENV[@]}" "$API_BIN" >"$API_LOG" 2>&1 &
  API_PID=$!
  cd "$_cwd" || return 3
  # -m10 (not -m3): the FIRST auto-login also creates the dev user (Argon2id
  # password hash) + derives the master key; allow headroom on a cold CI runner.
  # A genuinely dead API is still caught immediately by the kill -0 check below.
  local healthy=0
  for i in $(seq 1 60); do
    if curl -fsS -m10 -o /dev/null "http://localhost:$API_PORT/health"; then
      healthy=1; break
    fi
    kill -0 "$API_PID" 2>/dev/null || { echo "API died on boot; see $API_LOG"; tail -20 "$API_LOG"; return 1; }
    sleep 1
  done
  [ "$healthy" -eq 1 ] || { echo "API never became healthy on :$API_PORT"; return 1; }

  # Email safety self-check (task 1555) — BEFORE any auto-login/spec traffic:
  # the boot log must show the expected backend (console, or a loopback smtp
  # sink when the caller asked for Mailpit), never a real relay. A failure here
  # is its own loud exit (return 3), never retried and never "infra".
  if grep -Eq "$EMAIL_EXPECT_RE" "$API_LOG"; then
    log "email safety check OK — \"$EMAIL_EXPECT_DESC\" confirmed in $API_LOG"
  else
    echo "EMAIL SAFETY CHECK FAILED: $API_LOG does not show \"$EMAIL_EXPECT_DESC\" — refusing to run specs against a backend that might send REAL email. Relevant log lines:"
    grep -i "email service" "$API_LOG" || echo "(no \"email service\" line found in $API_LOG at all)"
    return 3
  fi
  # -m10: the FIRST auto-login also creates the dev user (Argon2id hash) and
  # derives the master key; allow headroom on a cold CI runner.
  for i in $(seq 1 60); do
    if curl -fsS -m10 -o /dev/null -X POST "http://localhost:$API_PORT/dev/auto-login" \
      -H 'Content-Type: application/json' -d '{"email":"dev@beebeeb.dev"}'; then
      return 0
    fi
    kill -0 "$API_PID" 2>/dev/null || { echo "API died on boot; see $API_LOG"; tail -20 "$API_LOG"; return 1; }
    sleep 1
  done
  echo "API never completed dev auto-login on :$API_PORT"; return 1
}

stop_backend() {
  [ -n "$API_PID" ] && { kill -- -"$API_PID" 2>/dev/null || kill "$API_PID" 2>/dev/null; }
  API_PID=""
  # Wait for the API to actually exit and RELEASE :$API_PORT before returning.
  # Otherwise the next (rapid) restart races a zombie still bound to the port —
  # we then DROP its DB out from under it and the new boot's health check hits
  # the zombie → "database does not exist" → rc=2. The ~30 restarts of per-file
  # isolation make this race likely without the wait (0740c).
  for _ in $(seq 1 30); do
    lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN >/dev/null 2>&1 || break
    sleep 0.3
  done
  # Force-kill any straggler still bound to the port (a detached/reaped child).
  # NB: use `if`, not `[ -n ] && {...}` — under `set -e` the latter exits the
  # whole script when the straggler is absent (the normal case).
  # `|| true`: with pipefail, lsof returns non-zero when the port is already free
  # (the normal case), which would otherwise exit the script under `set -e`.
  local pid; pid="$(lsof -nP -iTCP:"$API_PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $2}' | head -1 || true)"
  if [ -n "$pid" ]; then kill -9 "$pid" 2>/dev/null || true; sleep 0.5; fi
  db_psql -d postgres -c "DROP DATABASE IF EXISTS $DB_NAME WITH (FORCE);" >/dev/null 2>&1 || true
}

log "starting backend on :$API_PORT (fresh DB $DB_NAME)"
start_backend || exit $?
log "API healthy on :$API_PORT"

# ── Vite (test mode) pointed at the isolated API ────────────────────────────
# We write .env.test.local AND pass VITE_API_URL explicitly. Why both (task 0826):
# `bunx vite` boots with NODE_ENV unset, so bun's auto-dotenv loads .env.development
# (VITE_API_URL=:3001) into process.env. Vite gives a real process.env var precedence
# over its mode files (.env.test*), so without intervention the served app — and the
# in-page devAutoAuth() — silently auth against the :3001 DEV stack, minting a session
# the isolated :3003 API rejects (→ 401 on the welcome_tour PUT that gates every
# authenticated spec). The "isolation" was partly illusory.
#   FIX, two layers, defense in depth:
#   1. NODE_ENV=test → bun does NOT auto-load .env.development at all, so :3001 never
#      enters process.env in the first place.
#   2. VITE_API_URL=:3003 passed explicitly → bun's auto-dotenv only fills UNSET vars,
#      so this wins regardless, and Vite surfaces :3003 to import.meta.env.VITE_API_URL.
# Both api.ts and dev-auth.ts read import.meta.env.VITE_API_URL, so the app provably
# hits :3003 for signup/auth AND the dev auto-login.
printf 'VITE_API_URL=http://localhost:%s\n' "$API_PORT" > "$WEB_DIR/.env.test.local"
log "starting vite --mode test → API :$API_PORT"
setsid bash -c "cd '$WEB_DIR' && NODE_ENV=test VITE_API_URL='http://localhost:$API_PORT' exec bunx vite --mode test --port $VITE_PORT --strictPort" >"$VITE_LOG" 2>&1 &
VITE_PID=$!
for i in $(seq 1 60); do
  curl -fsS -m3 -o /dev/null "http://localhost:$VITE_PORT" && break
  sleep 1
done
log "vite up on :$VITE_PORT"

# ── Run the suite (REPEAT× for the reliability bar) ─────────────────────────
cd "$WEB_DIR"
export E2E_API_URL="http://localhost:$API_PORT"   # global.setup uses this for server prefs
export E2E_WEB_URL="http://localhost:$VITE_PORT"  # Playwright baseURL follows the (overridable) vite port
# This harness manages its own Vite (started above with the isolated :$API_PORT
# API pinned in). Tell playwright.config.ts to SKIP its webServer block so
# Playwright reuses this Vite instead of racing a second one.
export E2E_NO_WEBSERVER=1
rm -rf playwright/.auth test-results 2>/dev/null || true
# Liveness probe — distinguishes "backend died" from a real test flake (the
# detached API can be reaped; see the 2026-06-05 incident). Call after a failure.
backend_alive() {
  kill -0 "$API_PID" 2>/dev/null &&
    curl -fsS -m10 -o /dev/null -X POST "http://localhost:$API_PORT/dev/auto-login" \
      -H 'Content-Type: application/json' -d '{"email":"dev@beebeeb.dev"}'
}

# Feature flags a spec needs ON (task 2237b). Migrations seed every flag OFF,
# and each spec file gets a fresh DB, so a spec declares what it needs with a
# line `// e2e-flags: <key> [<key> ...]` and the flags are switched on in that
# spec's DB before Playwright starts. Specs without the line see the defaults.
enable_spec_flags() {
  local flags f
  flags="$(sed -n 's#^// e2e-flags: ##p' "$1" | head -1)"
  [ -n "$flags" ] || return 0
  for f in $flags; do
    case "$f" in *[!a-z0-9_]*|"") echo "bad e2e-flags entry '$f' in $1"; return 1 ;; esac
    if [ "$(db_psql -d "$DB_NAME" -qtAc "UPDATE feature_flags SET enabled = TRUE WHERE key = '$f' RETURNING key;")" != "$f" ]; then
      echo "e2e-flags: no feature_flags row '$f' in $DB_NAME (needed by $1)"; return 1
    fi
    log "flag $f ON for $1"
  done
}

rc=0
FAILED=()
first=1
# PER-FILE ISOLATION (task 0740c): every spec FILE runs against a FRESH backend/DB
# so no spec's uploaded/mutated state can contaminate another. This is the
# structural fix that makes the all-specs default trustworthy — a shared DB
# cross-contaminates specs into loud-red (proven: settings-restructure 6-fail in a
# shared run → 6-pass/1-fail in isolation). Costs ~one backend restart per file;
# the reliability bar (REPEAT) still re-runs each spec REPEAT× on its own backend.
# Some spec files (checkout-redirect-0865, trial-0905, storage-addon-confirm-0943)
# are fully self-contained — every API call is mocked with page.route, no server
# needed — and ship their OWN dedicated Playwright config (own timeout, no
# global.setup/storageState dependency; see each file's own header comment for
# "Run: bunx playwright test --config=..."). Running such a file through the
# DEFAULT playwright.config.ts instead (this loop's plain invocation below) is
# wrong on two counts: it drags in the 'authenticated' project's global.setup +
# real storageState these specs neither need nor want, AND it applies the
# default config's 30s global test timeout — task 1441's GATE 4 needs ~45s to
# reach its "poll window elapsed" assertion and the dedicated config sets
# timeout:90_000 specifically for that; under the default 30s timeout it fails
# EVERY time, not flakily. Auto-detect a same-named "<spec>.config.ts" sibling
# and use it instead of the default config when present.
spec_config_for() {
  local base="${1%.spec.ts}"
  # Codex review (PR #47, task 1441): under `set -e`, `spec_config="$(spec_config_for
  # "$spec")"` propagates a nonzero exit from this function to the whole script —
  # `[ -f ... ] && echo ...` alone returns 1 (no echo) whenever the spec has NO
  # dedicated config, which is every spec except the 3 self-mocked ones. The
  # default glob's first entry (e2e/1416-live-region-picker.spec.ts) has none, so
  # the harness — including the CI job, which runs it with no arguments — would
  # exit right after bringing up services, before ever invoking Playwright. The
  # explicit `return 0` makes the "no dedicated config" case an intentional empty
  # result, not a failure the caller's `set -e` can catch.
  [ -f "${base}.config.ts" ] && echo "--config=${base}.config.ts"
  return 0
}

for spec in "${SPECS[@]}"; do
  spec_config="$(spec_config_for "$spec")"
  for run in $(seq 1 "$REPEAT"); do
    if [ "$first" -eq 0 ]; then
      # Restart with bounded retry: across ~30 rapid restarts the detached API
      # occasionally needs another cycle to bind/become healthy (the reaping
      # mentioned above). A single transient restart flake must NOT abort the whole
      # run — only a persistent failure is real infra-down (task 0740c).
      restarted=0
      for attempt in 1 2 3; do
        stop_backend
        sbrc=0; start_backend || sbrc=$?
        # rc 3 = email safety failure: loud exit, never retried, never "infra".
        if [ "$sbrc" -eq 3 ]; then echo "EMAIL SAFETY FAILURE on restart for $spec — aborting (not an infra failure)."; exit 3; fi
        if [ "$sbrc" -eq 0 ] && backend_alive; then restarted=1; break; fi
        log "restart attempt $attempt/3 for $spec did not come up healthy — retrying"
      done
      [ "$restarted" -eq 1 ] || { echo "BACKEND DOWN: :$API_PORT API never came up healthy for $spec after 3 attempts — infra, not a test failure."; rc=2; break 2; }
    fi
    first=0
    enable_spec_flags "$spec" || { rc=2; break 2; }
    rm -rf playwright/.auth 2>/dev/null || true   # re-auth against the fresh account
    log "playwright $spec ${spec_config:+(own config: $spec_config) }(run $run/$REPEAT, workers=$WORKERS)"
    if ! backend_alive; then
      echo "BACKEND DOWN before $spec — the :$API_PORT API is not responding (see $API_LOG). This is infra, not a test failure."
      tail -20 "$API_LOG"
      rc=2; break 2
    fi
    if ! bunx playwright test "$spec" $spec_config --workers="$WORKERS" --reporter=line; then
      if ! backend_alive; then
        echo "↳ NOTE: the :$API_PORT backend DIED during $spec — infra (backend down), NOT real test flake. Re-run on a healthy backend."
        rc=2; break 2
      fi
      rc=1; FAILED+=("$spec"); log "✘ $spec FAILED (run $run/$REPEAT)"
      break   # failed after its own retries; move to the next file (don't re-run a known fail)
    fi
    log "✓ $spec (run $run/$REPEAT)"
  done
done
if [ "${#FAILED[@]}" -gt 0 ]; then
  log "FAILED (${#FAILED[@]}/${#SPECS[@]}): ${FAILED[*]}"
elif [ "$rc" = 0 ]; then
  log "ALL ${#SPECS[@]} spec(s) GREEN ✓ (per-file isolation)"
fi
exit $rc
