#!/usr/bin/env bash
# Full backup/restore cycle against a throwaway PostgreSQL cluster and a
# throwaway GPG key. Touches nothing outside its own temporary directory.
# Needs the PostgreSQL server binaries and gpg.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
if ! command -v initdb >/dev/null 2>&1; then
  bindir=$(find /usr/lib/postgresql -maxdepth 2 -name bin 2>/dev/null | sort -V | tail -1)
  [ -n "$bindir" ] || { echo "SKIP: PostgreSQL server binaries not found" >&2; exit 77; }
  PATH="$bindir:$PATH"
fi

work=$(mktemp -d /tmp/relaybk.XXXXXX)
cleanup() {
  for d in "$work/primary" "$work/recovered"; do
    [ ! -f "$d/postmaster.pid" ] || pg_ctl -D "$d" -m immediate stop >/dev/null 2>&1 || true
  done
  GNUPGHOME="$work/gpg" gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

pass() { echo "ok - $*"; }
fail() { echo "not ok - $*" >&2; exit 1; }
must_fail() {
  local label=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$label"; else pass "$label"; fi
}

unset DATABASE_URL PGPASSWORD PGSERVICE
export GNUPGHOME="$work/gpg" BACKUP_DIR="$work/backups" BACKUP_GPG_RECIPIENT=backup-test@example.invalid
export PGHOST="$work" PGPORT=54329 PGUSER=postgres PGDATABASE=relay TZ=UTC
unset BACKUP_S3_URI
mkdir -m 700 "$GNUPGHOME"
gpg --batch --quiet --passphrase '' --quick-gen-key "$BACKUP_GPG_RECIPIENT" default default never

initdb -D "$work/primary" -U postgres --auth=trust >/dev/null
cat >>"$work/primary/postgresql.conf" <<EOF
listen_addresses = ''
unix_socket_directories = '$work'
port = 54329
wal_level = replica
archive_mode = on
archive_command = 'BACKUP_DIR="$BACKUP_DIR" BACKUP_GPG_RECIPIENT="$BACKUP_GPG_RECIPIENT" GNUPGHOME="$GNUPGHOME" "$here/backup.sh" wal "%p" "%f"'
EOF
pg_ctl -D "$work/primary" -l "$work/primary.log" -w start >/dev/null
createdb relay
sql() { psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }
for f in "$here"/../../../services/relay/internal/store/migrations/*.up.sql; do
  psql -X -q -v ON_ERROR_STOP=1 -d relay -f "$f"
done
sql relay "INSERT INTO processed_events VALUES ('before', 'completed', 1, NULL)"

# Logical backup and restore.
dump=$("$here/backup.sh" logical)
[ -s "$dump" ] && [ -s "$dump.sha256" ] || fail "logical backup written"
if head -c 5 "$dump" | grep -q PGDMP; then fail "backup is encrypted"; fi
pass "encrypted logical backup written"

createdb restored
"$here/restore.sh" logical --target-db restored | grep -q '^DRY RUN' || fail "dry run by default"
[ "$(sql restored "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")" = 0 ] ||
  fail "dry run writes nothing"
pass "dry run by default writes nothing"
must_fail "wrong confirmation rejected" "$here/restore.sh" logical --target-db restored --confirm relay
"$here/restore.sh" logical --target-db restored --confirm restored >/dev/null
[ "$(sql restored "SELECT event_id FROM processed_events")" = before ] || fail "restored row"
pass "logical restore round trip"
must_fail "non-empty target refused" "$here/restore.sh" logical --target-db restored --confirm restored
must_fail "no backup before --at" "$here/restore.sh" logical --target-db restored --at 19700101T000000Z

cp "$dump" "$work/bad.dump.gpg"
sed "s/$(basename "$dump")/bad.dump.gpg/" "$dump.sha256" >"$work/bad.dump.gpg.sha256"
printf 'x' >>"$work/bad.dump.gpg"
must_fail "corrupted backup rejected" "$here/restore.sh" logical --target-db restored --file "$work/bad.dump.gpg"
must_fail "missing recipient rejected" env -u BACKUP_GPG_RECIPIENT "$here/backup.sh" logical

# Point-in-time recovery: keep a row written before the target, drop one written after.
"$here/backup.sh" base >/dev/null
sleep 2
sql relay "INSERT INTO processed_events VALUES ('kept', 'completed', 2, NULL)"
sleep 1
target=$(sql relay "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
sleep 1
sql relay "INSERT INTO processed_events VALUES ('lost', 'completed', 3, NULL)"
segment=$(sql relay "SELECT pg_walfile_name(pg_switch_wal())")
for _ in $(seq 1 60); do
  [ -s "$BACKUP_DIR/wal/$segment.gpg.sha256" ] && break
  sleep 1
done
[ -s "$BACKUP_DIR/wal/$segment.gpg.sha256" ] || fail "WAL segment archived"
pass "base backup and encrypted WAL archive"
pg_ctl -D "$work/primary" -m fast -w stop >/dev/null

must_fail "non-empty data dir refused" "$here/restore.sh" pitr --data-dir "$work/primary" \
  --target-time "$target" --confirm "$work/primary"
"$here/restore.sh" pitr --data-dir "$work/recovered" --target-time "$target" | grep -q '^DRY RUN' ||
  fail "pitr dry run"
[ ! -e "$work/recovered" ] || fail "pitr dry run writes nothing"
pass "pitr dry run writes nothing"
"$here/restore.sh" pitr --data-dir "$work/recovered" --target-time "$target" \
  --confirm "$work/recovered" >/dev/null
pg_ctl -D "$work/recovered" -l "$work/recovered.log" -w start >/dev/null || {
  cat "$work/recovered.log" >&2
  fail "recovered cluster starts"
}
rows=$(sql relay "SELECT string_agg(event_id, ',' ORDER BY updated_at) FROM processed_events")
[ "$rows" = "before,kept" ] || fail "recovered to target time (got: $rows)"
pass "point-in-time recovery stops at the target time"
echo "all backup/restore checks passed"
