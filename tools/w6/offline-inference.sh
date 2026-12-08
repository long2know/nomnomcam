#!/usr/bin/env bash
# Invoked by the W6 gate with an empty environment and only its synthetic snapshot.
set +x
set -Eeuo pipefail
umask 077
repo=$(pwd -P)
run=$1
node_id=$2
project=${run##*/}
die() { printf 'W6 offline inference: %s\n' "$1" >&2; exit 1; }
[[ $run == "$repo/"* && $project =~ ^nomnomcam-w6-[a-f0-9]{16}$ &&
   $node_id =~ ^sha256:[a-f0-9]{64}$ && $W6_CANDIDATE_ID =~ ^sha256:[a-f0-9]{64}$ ]] ||
  die 'Requires the isolated W6 project and loaded candidate and fixture image IDs.'

export DOCKER_DATA="$run/inference-copy"
export W6_LOCAL_MODEL W6_LOCAL_THREADS
W6_LOCAL_MODEL=$(jq -er .model tools/w5-fixtures/profile.json)
W6_LOCAL_THREADS=$(jq -er .threads tools/w5-fixtures/profile.json)
mkdir -m 0700 -- "$DOCKER_DATA" "$DOCKER_DATA/nomnomcam"
sudo -n tar --extract --numeric-owner --same-owner --same-permissions --file="$run/snapshot.tar" --directory="$DOCKER_DATA/nomnomcam"
stack=(docker compose --env-file "$run/fixture.env" -p "$project-offline"
  -f compose.production.yaml -f tools/w6/compose-offline.yaml)
fixture="$project-inference-probe"
cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if docker container inspect "$fixture" >/dev/null 2>&1; then
    docker rm -f "$fixture" >/dev/null || result=1
  fi
  "${stack[@]}" down -v >/dev/null 2>&1 || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for mode in default disconnected; do
  if [[ $mode == disconnected ]]; then
    export NOMNOMCAM_COPILOT_ENABLED=true NOMNOMCAM_COPILOT_CLIENT_ID=Iv23syntheticApp
  fi
  "${stack[@]}" create --force-recreate --no-build --pull never nomnomcam >/dev/null 2>&1 ||
    die 'Could not create the isolated production candidate.'
  id=$("${stack[@]}" ps -a -q nomnomcam)
  docker inspect "$id" | jq -e --arg id "$W6_CANDIDATE_ID" --arg data "$DOCKER_DATA/nomnomcam/data" \
    -f tools/w6/check-offline-container.jq >/dev/null ||
    die 'Refusing to start: expected exact image, restricted user, no network/credential injection and only the copied W6 bind.'
  "${stack[@]}" up --wait --wait-timeout 60 --no-recreate --no-build --pull never nomnomcam >/dev/null 2>&1 ||
    die 'Candidate did not become healthy without egress.'
  [[ $("${stack[@]}" ps -q nomnomcam) == "$id" ]] || die 'Did not start the inspected candidate.'

  # The test runner and instrumented local Ollama double can reach only this isolated loopback.
  # Neither the checkout, a host home, a socket nor the account-state file is mounted into them.
  if ! result=$(jq -er '.survivor.cookie | select(type == "string" and length > 0)' "$run/accounts.json" |
    docker run --rm -i --pull=never --name "$fixture" --network "container:$id" --user 1000:1000 \
      --cap-drop=ALL --security-opt=no-new-privileges:true --read-only --log-driver none \
      --tmpfs /scratch:uid=1000,gid=1000,mode=0700 --env HOME=/scratch --env W5_FIXTURE_CONTROL=/scratch \
      --mount "type=bind,source=$repo/tools/w6/offline-inference.mjs,target=/qa/tools/w6/offline-inference.mjs,readonly" \
      --mount "type=bind,source=$repo/tools/w6/private-api.mjs,target=/qa/tools/w6/private-api.mjs,readonly" \
      --mount "type=bind,source=$repo/tools/w5-fixtures,target=/qa/tools/w5-fixtures,readonly" \
      --mount "type=bind,source=$repo/contracts/schemas,target=/qa/contracts/schemas,readonly" \
      "$node_id" node /qa/tools/w6/offline-inference.mjs "$mode"); then
    die "The $mode capability and privacy check failed."
  fi
  [[ $result == "W6 offline inference ($mode): passed" ]] || die 'The required offline test did not complete.'
  printf '%s\n' "$result"
  # No SDK/CLI/tool process may remain running after either unauthorised or local-only requests.
  docker top "$id" -eo pid,args | awk -v main="$(docker inspect -f '{{.State.Pid}}' "$id")" \
    'NR > 1 && $1 == main { seen=1; next }
     NR > 1 && !(NF == 4 && $2 ~ /(^|\/)dotnet$/ && $3 == "NomNomCam.Api.dll" && $4 == "--health-probe") { bad=1 }
     END { exit (!seen || bad) }' ||
    die 'An unexpected child process remained in the application container.'
  "${stack[@]}" stop -t 30 nomnomcam >/dev/null 2>&1 || die 'The offline candidate did not stop.'
done
