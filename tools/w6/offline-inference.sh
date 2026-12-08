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
base_stack=(docker compose --env-file "$run/fixture.env" -p "$project-offline"
  -f compose.production.yaml -f tools/w6/compose-offline.yaml)
stack=("${base_stack[@]}")
fixture="$project-inference-probe"
owner_fixture_created=false
cleanup() {
  local result=$?
  trap - EXIT INT TERM
  if docker container inspect "$fixture" >/dev/null 2>&1; then
    docker rm -f "$fixture" >/dev/null || result=1
  fi
  "${stack[@]}" down -v >/dev/null 2>&1 || result=1
  if $owner_fixture_created; then
    rm -f -- "$notebook_file" && rmdir -- "$DOCKER_DATA/nomnomcam/secrets" || result=1
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
notebook_file="$DOCKER_DATA/nomnomcam/secrets/copilot.token"
for mode in default disconnected notebook-owner; do
  stack=("${base_stack[@]}")
  inspect_gate=tools/w6/check-offline-container.jq
  input='.survivor.cookie | select(type == "string" and length > 0)'
  runner=(docker run)
  model_mounts=(--env W5_FIXTURE_CONTROL=/scratch
    --mount "type=bind,source=$repo/tools/w5-fixtures,target=/qa/tools/w5-fixtures,readonly"
    --mount "type=bind,source=$repo/contracts/schemas,target=/qa/contracts/schemas,readonly")
  if [[ $mode == disconnected ]]; then
    export NOMNOMCAM_COPILOT_ENABLED=true NOMNOMCAM_COPILOT_CLIENT_ID=Iv23syntheticApp
  elif [[ $mode == notebook-owner ]]; then
    unset NOMNOMCAM_COPILOT_ENABLED NOMNOMCAM_COPILOT_CLIENT_ID
    # Match the survivor's receipt against the verified cold snapshot. Never print the captured ID.
    NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS=$(sudo -n cat -- "$run/backup.json" | jq -er --slurpfile receipts "$run/accounts.json" '
      select(.imageId == $ENV.W6_CANDIDATE_ID) |
      [.state.meals[] | select(.[1] == $receipts[0].survivor.meal.id) | .[0]] |
      select(length == 1) | .[0] | select(type == "string" and test("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$"))' 2>/dev/null) ||
      die 'Cannot identify the one synthetic owner in the qualified snapshot.'
    export NOMNOMCAM_COPILOT_NOTEBOOK_ACCOUNTS
    mkdir -m 0700 -- "$DOCKER_DATA/nomnomcam/secrets"
    owner_fixture_created=true
    printf '%s\n' 'W6_SYNTHETIC_STATUS_ONLY_NOT_A_GITHUB_CREDENTIAL' > "$notebook_file"
    chmod 0400 -- "$notebook_file"
    sudo -n chown 1000:1000 -- "$notebook_file"
    stack+=(-f deploy/compose.copilot-owner.yaml)
    [[ $("${stack[@]}" config --services 2>/dev/null) == nomnomcam ]] || die 'Unexpected service in the owner overlay.'
    inspect_gate=tools/w6/check-offline-owner.jq
    input='[.survivor.cookie, .erased.cookie] | select(all(.[]; type == "string" and length > 0 and length <= 8192) and .[0] != .[1])'
    runner=(timeout -k 5s 45s docker run)
    model_mounts=()
  fi
  "${stack[@]}" create --force-recreate --no-build --pull never nomnomcam >/dev/null 2>&1 ||
    die 'Could not create the isolated production candidate.'
  id=$("${stack[@]}" ps -a -q nomnomcam)
  docker inspect "$id" | jq -e --arg id "$W6_CANDIDATE_ID" --arg data "$DOCKER_DATA/nomnomcam/data" --arg file "$notebook_file" \
    -f "$inspect_gate" >/dev/null 2>&1 ||
    die 'Refusing to start: unexpected candidate, user, network, environment or mounts for the offline scenario.'
  "${stack[@]}" up --wait --wait-timeout 60 --no-recreate --no-build --pull never nomnomcam >/dev/null 2>&1 ||
    die 'Candidate did not become healthy without egress.'
  [[ $("${stack[@]}" ps -q nomnomcam) == "$id" ]] || die 'Did not start the inspected candidate.'

  if [[ $mode == notebook-owner ]]; then
    # Verify effective access as the actual app user without reading even the sentinel.
    timeout -k 2s 10s docker exec "$id" sh -eu -c '
      file=/run/secrets/nomnomcam-copilot-token
      test "$(id -u):$(id -g)" = 1000:1000
      test -f "$file"
      test ! -L "$file"
      test -s "$file"
      test -r "$file"
      test ! -w "$file"
      test "$(stat -c "%u:%g:%a" "$file")" = 1000:1000:400
    ' >/dev/null 2>&1 || die 'The owner fixture is not a private, readable, read-only single-file bind.'
  fi

  # The test runner and instrumented local Ollama double can reach only this isolated loopback.
  # Neither the checkout, a host home, a socket nor the account-state file is mounted into them.
  if ! result=$(jq -cer "$input" "$run/accounts.json" 2>/dev/null |
    "${runner[@]}" --rm -i --pull=never --name "$fixture" --network "container:$id" --user 1000:1000 \
      --cap-drop=ALL --security-opt=no-new-privileges:true --read-only --log-driver none \
      --tmpfs /scratch:uid=1000,gid=1000,mode=0700 --env HOME=/scratch "${model_mounts[@]}" \
      --mount "type=bind,source=$repo/tools/w6/offline-inference.mjs,target=/qa/tools/w6/offline-inference.mjs,readonly" \
      --mount "type=bind,source=$repo/tools/w6/private-api.mjs,target=/qa/tools/w6/private-api.mjs,readonly" \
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
