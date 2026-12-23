#!/usr/bin/env bash
# Restore backups produced by backup.sh. Safe by default: without --confirm
# nothing is written, the backup is only verified.
#
# Snapshot restore (logical dump):
#   restore.sh logical --target-db NAME [--file F | --at 20260101T000000Z] [--confirm NAME]
#
# Point-in-time recovery (base backup + archived WAL):
#   restore.sh pitr --data-dir NEW_DIR --target-time '2026-01-01 12:00:00+00'
#       [--file F] [--confirm NEW_DIR]
#
# Connection settings come from PGHOST, PGPORT, PGUSER and PGPASSFILE. The
# database name is always taken from --target-db, never from the environment.
# Decryption needs the private key in the GPG keyring of the invoking user (for
# pitr, the user that will start PostgreSQL).
#
# --file takes a local artifact. To restore from S3, download the artifact and
# its .sha256 file (and the wal/ directory for pitr) into BACKUP_DIR first.
set -euo pipefail
umask 077

die() {
  echo "restore: $*" >&2
  exit 1
}

require() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

verify_checksum() {
  local f=$1
  [ -f "$f" ] || die "backup not found: $f"
  [ -f "$f.sha256" ] || die "checksum file missing: $f.sha256"
  (cd "$(dirname "$f")" && sha256sum --quiet -c "$(basename "$f").sha256") >&2 ||
    die "checksum mismatch: $f"
}

# Newest logical backup taken at or before the given UTC stamp (or newest overall).
pick_logical() {
  local at=${1:-99999999T999999Z} best="" f stamp
  for f in "${BACKUP_DIR:?BACKUP_DIR is not set}"/logical/relay-*.dump.gpg; do
    [ -e "$f" ] || continue
    stamp=${f##*/relay-}
    stamp=${stamp%.dump.gpg}
    [[ "$stamp" > "$at" ]] || best=$f
  done
  [ -n "$best" ] || die "no logical backup at or before $at"
  echo "$best"
}

# Newest base backup that started before the recovery target.
pick_base() {
  local limit=$1 best="" f stamp
  for f in "${BACKUP_DIR:?BACKUP_DIR is not set}"/base/base-*.tar.gz.gpg; do
    [ -e "$f" ] || continue
    stamp=${f##*/base-}
    stamp=${stamp%.tar.gz.gpg}
    [[ "$stamp" < "$limit" ]] && best=$f
  done
  [ -n "$best" ] || die "no base backup taken before $limit"
  echo "$best"
}

restore_logical() {
  local file="" at="" target="" confirm=""
  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || die "missing value for $1"
    case "$1" in
      --file) file=$2 ;;
      --at) at=$2 ;;
      --target-db) target=$2 ;;
      --confirm) confirm=$2 ;;
      *) die "unknown option: $1" ;;
    esac
    shift 2
  done
  [ -n "$target" ] || die "--target-db is required"
  [[ "$target" =~ ^[A-Za-z0-9_-]+$ ]] || die "--target-db must be a plain database name"
  [ -z "$at" ] || [[ "$at" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "--at must look like 20260101T000000Z"
  [ -z "$confirm" ] || [ "$confirm" = "$target" ] || die "--confirm must repeat the target database name"

  require gpg
  require pg_restore
  [ -n "$file" ] || file=$(pick_logical "$at")
  verify_checksum "$file"

  # Decrypting and listing the archive proves it is readable before any write.
  gpg --batch --quiet --decrypt "$file" | pg_restore --list >/dev/null ||
    die "backup cannot be decrypted or is not a valid dump: $file"

  if [ -z "$confirm" ]; then
    echo "DRY RUN: $file is valid. Re-run with --confirm $target to restore into '$target'."
    return 0
  fi

  require psql
  local tables
  tables=$(psql --no-password -X -A -t -d "$target" -c \
    "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')") ||
    die "cannot connect to '$target' (create an empty database first)"
  [ "$tables" = "0" ] || die "'$target' already has $tables table(s); restore only into an empty database"

  gpg --batch --quiet --decrypt "$file" |
    pg_restore --no-password --exit-on-error --single-transaction --no-owner -d "$target"
  echo "Restored $file into '$target'."
}

restore_pitr() {
  local file="" data="" when="" confirm=""
  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || die "missing value for $1"
    case "$1" in
      --file) file=$2 ;;
      --data-dir) data=$2 ;;
      --target-time) when=$2 ;;
      --confirm) confirm=$2 ;;
      *) die "unknown option: $1" ;;
    esac
    shift 2
  done
  [ -n "$data" ] || die "--data-dir is required"
  [ -n "$when" ] || die "--target-time is required"
  [[ "$when" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?\+00$ ]] ||
    die "--target-time must be UTC, like '2026-01-01 12:00:00+00'"
  [ -z "$confirm" ] || [ "$confirm" = "$data" ] || die "--confirm must repeat --data-dir exactly"
  if [ -e "$data" ] && [ -n "$(ls -A -- "$data" 2>/dev/null || echo unreadable)" ]; then
    die "--data-dir must be empty or not exist; existing data is never overwritten"
  fi

  require gpg
  require tar
  : "${BACKUP_DIR:?BACKUP_DIR is not set}"
  local wal limit
  wal=$(cd "$BACKUP_DIR/wal" 2>/dev/null && pwd) || die "no archived WAL in $BACKUP_DIR/wal"
  [[ "$wal" != *[\'\"\\%]* ]] || die "BACKUP_DIR must not contain quotes, backslashes or %"
  limit=$(date -u -d "$when" +%Y%m%dT%H%M%SZ) || die "cannot parse --target-time"
  [ -n "$file" ] || file=$(pick_base "$limit")
  verify_checksum "$file"
  gpg --batch --quiet --decrypt "$file" | tar -tzf - >/dev/null ||
    die "base backup cannot be decrypted or read: $file"

  if [ -z "$confirm" ]; then
    echo "DRY RUN: would unpack $file into $data and recover to $when. Re-run with --confirm '$data'."
    return 0
  fi

  mkdir -p "$data"
  chmod 700 "$data"
  gpg --batch --quiet --decrypt "$file" | tar -xzf - -C "$data"

  # restore_command decrypts only segments whose checksum matches.
  cat >>"$data/postgresql.auto.conf" <<EOF
restore_command = 'cd "$wal" && sha256sum --status -c "%f.gpg.sha256" && gpg --batch --quiet --yes --output "\$OLDPWD/%p" --decrypt "%f.gpg"'
recovery_target_time = '$when'
recovery_target_action = 'pause'
archive_mode = off
EOF
  : >"$data/recovery.signal"
  cat <<EOF
Prepared $data. Nothing has been started. Next:
  1. pg_ctl -D '$data' -o '-p 5433' start
  2. Check the data, then: psql -p 5433 -c 'SELECT pg_wal_replay_resume()'
EOF
}

main() {
  local mode=${1:-}
  [ $# -eq 0 ] || shift
  case "$mode" in
    logical) restore_logical "$@" ;;
    pitr) restore_pitr "$@" ;;
    *) die "usage: restore.sh logical|pitr [options] (see the header of this script)" ;;
  esac
}

main "$@"
