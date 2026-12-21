#!/usr/bin/env bash
# Fail unless new code is rated A for security and maintainability.
# Env: SONAR_TOKEN, and optionally SONAR_HOST_URL, PR_NUMBER, BRANCH_NAME.
set -euo pipefail

die() {
  echo "sonar gate: $*" >&2
  exit 1
}

[ -n "${SONAR_TOKEN:-}" ] || die "SONAR_TOKEN is not set"
root=$(cd "$(dirname "$0")/.." && pwd)
project=$(sed -n 's/^sonar\.projectKey=//p' "$root/sonar-project.properties")
[ -n "$project" ] || die "sonar.projectKey not found"

url="${SONAR_HOST_URL:-https://sonarcloud.io}/api/measures/component"
url+="?component=$project&metricKeys=new_security_rating,new_maintainability_rating"
if [ -n "${PR_NUMBER:-}" ]; then
  url+="&pullRequest=$PR_NUMBER"
elif [ -n "${BRANCH_NAME:-}" ]; then
  url+="&branch=$(jq -rn --arg b "$BRANCH_NAME" '$b|@uri')"
fi

# The token is passed on stdin so it does not appear in the process list.
body=$(printf 'user = "%s:"\n' "$SONAR_TOKEN" | curl -fsS --max-time 60 -K - "$url") ||
  die "could not read measures from SonarQube"
jq -e '.component.measures' >/dev/null <<<"$body" || die "unexpected response from SonarQube"

failed=0
for metric in new_security_rating new_maintainability_rating; do
  # Ratings are 1.0 (A) to 5.0 (E). New-code values sit under period(s).
  value=$(jq -r --arg m "$metric" \
    '[.component.measures[] | select(.metric == $m) | (.period.value // .periods[0].value // .value)][0] // empty' <<<"$body")
  if [ -z "$value" ]; then
    echo "$metric: no value (no new code to rate)"
  elif [ "${value%.*}" = 1 ]; then
    echo "$metric: A"
  else
    echo "$metric: rating $value, A required" >&2
    failed=1
  fi
done
exit "$failed"
