#!/usr/bin/env bash
set +x
set -Eeuo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
fail() { printf 'Offline Copilot runtime gate: %s\n' "$1" >&2; exit 1; }
id=${1:-}
[[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Supply the full, already-loaded candidate image ID.'
endpoint=${DOCKER_HOST:-}
if [[ -n ${DOCKER_CONTEXT:-} || -z $endpoint ]]; then
  endpoint=$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')
fi
[[ $endpoint == unix:///* ]] || fail 'A local Docker Engine is required.'

name="nomnomcam-runtime-$(openssl rand -hex 12)"
home="$PWD/artifacts/$name"
mkdir -p -- artifacts
mkdir -m 0700 -- "$home"
cli=(env -i PATH="$PATH" HOME="$home" DOCKER_CONFIG="$home" DOCKER_HOST="$endpoint" docker)
cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if "${cli[@]}" container inspect "$name" >/dev/null 2>&1; then
    "${cli[@]}" rm -f "$name" >/dev/null || result=1
  fi
  rm -rf -- "$home" || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if output=$(timeout -k 5s 30s "${cli[@]}" run --rm --name "$name" --pull=never --network none --user 1000:1000 \
    --cap-drop=ALL --security-opt=no-new-privileges:true --read-only --log-driver none \
    --tmpfs /scratch:uid=1000,gid=1000,mode=0700 --env HOME=/scratch --env TMPDIR=/scratch \
    "$id" --copilot-runtime-probe 2>/dev/null); then
  grep -Fxq 'Copilot SDK in-process runtime 1.0.122 is available.' <<< "$output" ||
    fail 'Expected native runtime 1.0.122 callback was absent (not a web readiness check).'
else
  fail "Native SDK callback failed as UID 1000 on the offline candidate (exit $?, diagnostics withheld)."
fi
printf 'Offline Copilot runtime gate: bundled in-process runtime 1.0.122 passed.\n'
