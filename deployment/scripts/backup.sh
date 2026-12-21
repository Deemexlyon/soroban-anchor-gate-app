#!/usr/bin/env bash
# Encrypted PostgreSQL backups for the relay database.
#
# Usage:
#   backup.sh [logical]          pg_dump snapshot, GPG-encrypted
#   backup.sh base               pg_basebackup for point-in-time recovery, GPG-encrypted
#   backup.sh wal <path> <name>  archive one WAL segment (PostgreSQL archive_command)
#
# Connection settings come from the standard libpq variables (PGHOST, PGPORT,
# PGUSER, PGDATABASE, PGPASSFILE). Do not put passwords in this file.
#
# Required:
#   BACKUP_GPG_RECIPIENT  key id or email of the PUBLIC key to encrypt to
#   BACKUP_DIR            local directory for encrypted artifacts
# Optional:
#   BACKUP_S3_URI         e.g. s3://bucket/relay (uses the AWS CLI credential chain)
#   BACKUP_S3_ENDPOINT    endpoint for S3-compatible storage
#
# Example crontab (nightly logical dump, weekly base backup):
#   0 2 * * *  . /etc/relay-backup.env && /opt/relay/deployment/scripts/backup.sh logical
#   0 3 * * 0  . /etc/relay-backup.env && /opt/relay/deployment/scripts/backup.sh base
set -euo pipefail
umask 077

die() {
  echo "backup: $*" >&2
  exit 1
}

require() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

encrypt_to() {
  gpg --batch --yes --trust-model always \
    --recipient "$BACKUP_GPG_RECIPIENT" --encrypt --output "$1"
}

upload() {
  [ -n "${BACKUP_S3_URI:-}" ] || return 0
  local args=()
  [ -z "${BACKUP_S3_ENDPOINT:-}" ] || args+=(--endpoint-url "$BACKUP_S3_ENDPOINT")
  aws "${args[@]}" s3 cp --only-show-errors "$1" "${BACKUP_S3_URI%/}/$2" ||
    die "upload failed: $2"
}

# Publish a finished artifact: checksum it, move it into place, then upload.
publish() {
  local partial=$1 final=$2 key=$3
  [ -s "$partial" ] || die "empty artifact: $final"
  mv "$partial" "$final"
  (cd "$(dirname "$final")" && sha256sum "$(basename "$final")" >"$(basename "$final").sha256")
  upload "$final" "$key"
  upload "$final.sha256" "$key.sha256"
}

main() {
  local mode=${1:-logical}
  case "$mode" in
    logical | base) ;;
    wal) [ $# -eq 3 ] || die "usage: backup.sh wal <path> <name>" ;;
    *) die "unknown mode: $mode" ;;
  esac

  [ -n "${BACKUP_GPG_RECIPIENT:-}" ] || die "BACKUP_GPG_RECIPIENT is not set"
  [ -n "${BACKUP_DIR:-}" ] || die "BACKUP_DIR is not set"
  require gpg
  require sha256sum
  [ -z "${BACKUP_S3_URI:-}" ] || require aws
  gpg --batch --list-keys "$BACKUP_GPG_RECIPIENT" >/dev/null 2>&1 ||
    die "no public key for $BACKUP_GPG_RECIPIENT"

  local stamp
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  tmp=""
  trap '[ -z "$tmp" ] || rm -rf -- "$tmp"' EXIT

  case "$mode" in
    logical)
      require pg_dump
      mkdir -p "$BACKUP_DIR/logical"
      tmp=$(mktemp -d "$BACKUP_DIR/.tmp.XXXXXX")
      local out="$BACKUP_DIR/logical/relay-$stamp.dump.gpg"
      [ ! -e "$out" ] || die "refusing to overwrite $out"
      # Streamed: the plaintext dump never touches disk.
      pg_dump --format=custom --no-password | encrypt_to "$tmp/out"
      publish "$tmp/out" "$out" "logical/$(basename "$out")"
      echo "$out"
      ;;
    base)
      require pg_basebackup
      mkdir -p "$BACKUP_DIR/base"
      tmp=$(mktemp -d "$BACKUP_DIR/.tmp.XXXXXX")
      local out="$BACKUP_DIR/base/base-$stamp.tar.gz.gpg"
      [ ! -e "$out" ] || die "refusing to overwrite $out"
      # Tar to stdout requires --wal-method=fetch and a cluster without extra tablespaces.
      pg_basebackup --pgdata=- --format=tar --wal-method=fetch --checkpoint=fast --gzip --no-password |
        encrypt_to "$tmp/out"
      publish "$tmp/out" "$out" "base/$(basename "$out")"
      echo "$out"
      ;;
    wal)
      local src=$2 name=$3
      [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid WAL name"
      mkdir -p "$BACKUP_DIR/wal"
      local out="$BACKUP_DIR/wal/$name.gpg"
      # PostgreSQL retries a segment after a partial failure. A segment already
      # stored locally is re-uploaded but never re-encrypted over.
      if [ -e "$out" ]; then
        (cd "$BACKUP_DIR/wal" && sha256sum --quiet -c "$name.gpg.sha256") ||
          die "existing archive for $name fails its checksum"
        upload "$out" "wal/$name.gpg"
        upload "$out.sha256" "wal/$name.gpg.sha256"
        return 0
      fi
      tmp=$(mktemp -d "$BACKUP_DIR/.tmp.XXXXXX")
      encrypt_to "$tmp/out" <"$src"
      publish "$tmp/out" "$out" "wal/$name.gpg"
      ;;
  esac
}

main "$@"
