#!/usr/bin/env bash
set +x
set -Eeuo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
repo=$(pwd -P)

fail() { printf 'W6 production gate: %s\n' "$*" >&2; exit 1; }

[[ ${W6_CANDIDATE_ID:-} =~ ^sha256:[0-9a-f]{64}$ && ${W6_MANIFEST_DIGEST:-} =~ ^sha256:[0-9a-f]{64}$ &&
   -n ${W6_CANDIDATE_IMAGE:-} ]] || fail 'Load the candidate and supply its OCI manifest digest and image ID.'
case ${W6_BROWSERS:-} in
  chromium,webkit|webkit,chromium) IFS=, read -ra engines <<< "$W6_BROWSERS" ;;
  *) fail 'W6_BROWSERS must contain Chromium and WebKit exactly once.' ;;
esac
[[ -n ${W6_WORK_ROOT:-} ]] || fail 'Set W6_WORK_ROOT to private runner workspace storage.'
work_root=$(realpath -m -- "$W6_WORK_ROOT")
[[ $work_root == "$repo/"* ]] || fail 'W6_WORK_ROOT must be below the release checkout.'
endpoint=${DOCKER_HOST:-}
if [[ -n ${DOCKER_CONTEXT:-} || -z $endpoint ]]; then
  endpoint=$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')
fi
[[ $endpoint == unix:///* ]] || fail 'Do not run the test gate against a remote Docker context.'
docker info --format '{{.ServerVersion}}' > /dev/null || fail 'A local Docker Engine is required.'
[[ $(docker image inspect --format '{{.Id}}' -- "$W6_CANDIDATE_IMAGE") == "$W6_CANDIDATE_ID" ]] ||
  fail 'The loaded image reference is not the qualified OCI configuration.'
bash tools/w6/copilot-runtime-probe.sh "$W6_CANDIDATE_ID"
for tool in jq openssl certutil unshare setpriv; do
  command -v "$tool" > /dev/null || fail "Missing runner tool: $tool."
done
sudo -n true || fail 'The test runner must be able to provision private UID/GID 1000 binds.'

project="nomnomcam-w6-$(openssl rand -hex 8)"
run="$work_root/$project"
mkdir -p -- "$work_root"
mkdir -m 0700 -- "$run"
export W6_RUN_DIR="$run" DOCKER_DATA="$run/source" BASE_URL=/nomnomcam
export TMPDIR="$run/tmp"
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
unset NODE_TLS_REJECT_UNAUTHORIZED NODE_OPTIONS W3_SCREENSHOTS W0_BROWSER CHROMIUM_PATH CURL_CA_BUNDLE SSL_CERT_FILE SSL_CERT_DIR
unset NOMNOMCAM_{PRODUCTION_IMAGE,PULL_POLICY,UID,GID,HOST_PORT,BASE_URL,ACCOUNTS_ENABLED}
unset NOMNOMCAM_COPILOT_{ENABLED,CLIENT_ID} NomNomCam__Copilot__{Enabled,ClientId}
unset NOMNOMCAM_COPILOT_NOTEBOOK_{ACCOUNTS,APP_ID,INSTALLATION_ID} NomNomCam__Copilot__Notebook__AccountIds
unset NOMNOMCAM_SMTP_{ENABLED,HOST,PORT,SECURITY,USERNAME,PASSWORD,FROM}
unset NomNomCam__Smtp__{Enabled,Host,Port,Security,Username,Password,From}
base=(docker compose --env-file "$run/fixture.env" -p "$project" -f compose.production.yaml)
runtime=("${base[@]}" -f tools/w6/compose.yaml)
used_docker=false
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if $used_docker; then
    if docker container inspect "$project-maintenance" >/dev/null 2>&1 &&
       ! docker container rm -f "$project-maintenance" >/dev/null 2>&1; then
      printf 'W6 cleanup: could not remove the test maintenance container.\n' >&2
      status=1
    fi
    if ! "${runtime[@]}" down -v > "$run/cleanup.log" 2>&1; then
      printf 'W6 cleanup: could not remove the isolated test project %s.\n' "$project" >&2
      status=1
    fi
  fi
  if ! sudo -n rm -rf -- "$run"; then
    printf 'W6 cleanup: could not remove the private test storage for %s.\n' "$project" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "W6 production gate: command failed at line %s.\n" "$LINENO" >&2' ERR

smtp_password=$(openssl rand -hex 16)
{
  printf 'NOMNOMCAM_PRODUCTION_IMAGE=ghcr.io/long2know/nomnomcam@%s\n' "$W6_MANIFEST_DIGEST"
  printf '%s\n' 'NOMNOMCAM_HOST_PORT=0' 'NOMNOMCAM_ACCOUNTS_ENABLED=true' 'NOMNOMCAM_SMTP_ENABLED=true' \
    'NOMNOMCAM_SMTP_HOST=mailpit' 'NOMNOMCAM_SMTP_PORT=1025' 'NOMNOMCAM_SMTP_SECURITY=starttls' \
    'NOMNOMCAM_SMTP_USERNAME=w6-fixture' 'NOMNOMCAM_SMTP_FROM=w6-sender@example.test'
  printf 'NOMNOMCAM_SMTP_PASSWORD=%s\n' "$smtp_password"
} > "$run/fixture.env"

mkdir -m 0700 -- "$TMPDIR" "$run/certs" "$run/proxy" "$run/mailpit" "$run/browser-home"
ca="$run/certs/ca-certificates.crt"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=NomNomCam W6 disposable test CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$run/ca.key" -out "$ca" > "$run/cert.log" 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' \
  -keyout "$run/proxy/proxy.key" -out "$run/proxy.csr" >> "$run/cert.log" 2>&1
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature,keyEncipherment' \
  'extendedKeyUsage=serverAuth' 'subjectAltName=IP:127.0.0.1' > "$run/extensions"
openssl x509 -req -in "$run/proxy.csr" -CA "$ca" -CAkey "$run/ca.key" -set_serial "0x$(openssl rand -hex 16)" \
  -days 1 -extfile "$run/extensions" -out "$run/proxy/proxy.crt" >> "$run/cert.log" 2>&1
rm -- "$run/ca.key"

# MailKit checks revocation for issued leaves. Trust only the single disposable SMTP certificate in the app.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=mailpit' \
  -addext 'basicConstraints=critical,CA:FALSE' -addext 'keyUsage=critical,digitalSignature,keyEncipherment' \
  -addext 'extendedKeyUsage=serverAuth' -addext 'subjectAltName=DNS:mailpit' \
  -keyout "$run/mailpit/mailpit.key" -out "$run/mailpit/mailpit.crt" >> "$run/cert.log" 2>&1
chmod 0644 "$ca" "$run/mailpit/mailpit.crt"
sudo -n chown -R 1654:1654 -- "$run/proxy" "$run/mailpit"
openssl rehash "$run/certs"

export NODE_EXTRA_CA_CERTS="$ca"
browser_home="$run/browser-home"
mkdir -p -- "$browser_home/.pki/nssdb" "$browser_home/.local/share"
ln -s ../../.pki "$browser_home/.local/share/pki"
certutil -N --empty-password -d "sql:$browser_home/.pki/nssdb"
certutil -A -d "sql:$browser_home/.pki/nssdb" -t 'C,,' -n 'NomNomCam W6 disposable CA' -i "$ca"

create_bind() {
  local root=$1 storage="$1/nomnomcam"
  mkdir -m 0700 -- "$root" "$storage"
  sudo -n install -d -o 1000 -g 1000 -m 0755 -- "$storage/data"
}

check_rendered_ports() {
  jq -e --arg digest "$W6_MANIFEST_DIGEST" '
    .services.nomnomcam as $app |
    $app.image == ("ghcr.io/long2know/nomnomcam@" + $digest) and
    $app.platform == "linux/amd64" and $app.pull_policy == "always" and $app.user == "1000:1000" and
    $app.environment.BASE_URL == "/nomnomcam" and
    $app.environment.NomNomCam__BehindHttpsProxy == "true" and
    $app.environment.NomNomCam__Accounts__Enabled == "true" and
    $app.environment.NomNomCam__Copilot__Enabled == "false" and $app.environment.NomNomCam__Copilot__ClientId == "" and
    $app.environment.NomNomCam__Smtp__Enabled == "true" and $app.environment.NomNomCam__Smtp__Security == "starttls" and
    ($app.environment.NomNomCam__AI__Enabled // "false") == "false" and
    $app.cap_drop == ["ALL"] and ($app.security_opt | index("no-new-privileges:true")) != null and
    $app.healthcheck.test == ["CMD", "dotnet", "NomNomCam.Api.dll", "--health-probe"] and
    all(.services[]; .network_mode != "host") and
    [$app.ports[] | [.host_ip, (.published | tostring), .target, .protocol]] == [["127.0.0.1", "8920", 8080, "tcp"]] and
    all(.services | to_entries[] | select(.key != "nomnomcam"); ((.value.ports // []) | length) == 0)
  ' "$1" > /dev/null || fail 'Rendered production Compose did not preserve the candidate, isolation or loopback-only app port.'
}

preflight() {
  NOMNOMCAM_HOST_PORT=8920 "${base[@]}" "$@" config --format json | tee "$run/production.json" |
    sudo -n python3 -B tools/check-production-config.py
  check_rendered_ports "$run/production.json"
}

create_bind "$DOCKER_DATA"
preflight
mkdir -m 0700 -- "$DOCKER_DATA/nomnomcam/secrets"
printf '%s\n' "$smtp_password" > "$DOCKER_DATA/nomnomcam/secrets/smtp.password"
unset smtp_password
sudo -n chown 1000:1000 -- "$DOCKER_DATA/nomnomcam/secrets/smtp.password"
preflight -f deploy/compose.production.smtp.yaml
rm -- "$DOCKER_DATA/nomnomcam/secrets/smtp.password"
# Render and preflight the explicit global organization overlay only; no running container receives this sentinel.
org_key="$DOCKER_DATA/nomnomcam/secrets/copilot-app.pem"
printf '%s\n' 'W6_SYNTHETIC_PREFLIGHT_ONLY_NOT_A_PRIVATE_KEY' > "$org_key"
chmod 0400 -- "$org_key"
sudo -n chown 1000:1000 -- "$org_key"
NOMNOMCAM_COPILOT_NOTEBOOK_APP_ID=123 NOMNOMCAM_COPILOT_NOTEBOOK_INSTALLATION_ID=456 \
  preflight -f deploy/compose.copilot-org-all.yaml
rm -- "$org_key"
rmdir -- "$DOCKER_DATA/nomnomcam/secrets"
if [[ -f compose.ollama.yaml ]]; then
  preflight -f compose.ollama.yaml --profile local-ai
  jq -e '.services.ollama and .networks.inference.internal == true and
    (.services.ollama.networks | keys) == ["inference"]' "$run/production.json" > /dev/null ||
    fail 'The optional model service is not on its private inference network.'
fi

used_docker=true
"${runtime[@]}" pull --quiet proxy mailpit
"${runtime[@]}" up -d --no-deps --no-build --pull never proxy mailpit > "$run/compose.log" 2>&1 ||
  fail 'The disposable TLS proxy and Mailpit could not start.'

loopback_port() {
  local mapping
  mapping=$("${runtime[@]}" port "$1" "$2") || fail "Could not read the mapped $1 port."
  [[ $mapping =~ ^127\.0\.0\.1:[1-9][0-9]{0,4}$ ]] || fail "The isolated $1 service does not have a runner-only port."
  printf '%s\n' "$mapping"
}
proxy_endpoint=$(loopback_port proxy 8443)
mail_endpoint=$(loopback_port mailpit 8025)
export W3_URL="https://$proxy_endpoint/nomnomcam" W3_MAILPIT_URL="http://$mail_endpoint"
export W0_URL="$W3_URL"
curl_local=(curl --disable --noproxy '*' --silent --show-error --max-time 4)
"${curl_local[@]}" --fail --retry 20 --retry-all-errors --retry-delay 1 "$W3_MAILPIT_URL/api/v1/messages" >/dev/null ||
  fail 'The isolated mail inbox is not ready.'

container=
inspect_runtime() {
  local direct
  [[ $(docker inspect --format '{{.Image}}' "$container") == "$W6_CANDIDATE_ID" ]] ||
    fail 'The running web container has a different image ID.'
  [[ $(docker inspect --format '{{.State.Health.Status}}' "$container") == healthy ]] ||
    fail 'The running web container is not healthy.'
  docker inspect --format '{{json .Mounts}}' "$container" |
    jq -e --arg data "$DOCKER_DATA/nomnomcam/data" --arg smtp "$run/mailpit/mailpit.crt" \
      -f tools/w6/check-runtime-mounts.jq >/dev/null ||
    fail 'The runtime must mount only the production data bind and the read-only Mailpit certificate.'
  docker exec -i "$container" sh -eu <<'SH'
test "$(awk '/^Uid:/ {print $2, $3, $4, $5}' /proc/1/status)" = "1000 1000 1000 1000"
test "$(awk '/^Gid:/ {print $2, $3, $4, $5}' /proc/1/status)" = "1000 1000 1000 1000"
test "$(awk '/^CapEff:/ {print $2}' /proc/1/status)" = 0000000000000000
test "$(awk '/^CapBnd:/ {print $2}' /proc/1/status)" = 0000000000000000
test "$(awk '/^NoNewPrivs:/ {print $2}' /proc/1/status)" = 1
for wrapper in copilot copilot-runtime copilot-launcher runtime.node; do
  path="/app/runtimes/linux-x64/native/$wrapper"
  test ! -e "$path" && test ! -L "$path" || exit 1
done
test -d /data
test ! -L /data
test -d /data/keys
test ! -L /data/keys
SH
  direct=$(loopback_port nomnomcam 8080)
  export W6_DIRECT_URL="http://$direct/nomnomcam"
}

inspect_lookup_key() {
  docker exec "$container" sh -eu -c '
    key=/data/identity.lookup.v1
    test -f "$key"
    test ! -L "$key"
    test -s "$key"
  ' || fail 'The app did not load a non-empty protected lookup key in the data bind.'
}

inspect_fresh_permissions() {
  if ! docker exec -i "$container" sh -eu <<'SH'
test "$(awk '/^Umask:/ {print $2}' /proc/1/status)" = 0022
test "$(stat -c '%u:%g:%a' /data)" = 1000:1000:755
test "$(stat -c '%u:%g:%a' /data/keys)" = 1000:1000:700
for file in /data/nomnomcam.db /data/nomnomcam.db-wal /data/nomnomcam.db-shm /data/.nomnomcam.lock \
            /data/identity.lookup.v1 /data/keys/key-*.xml; do
  test -f "$file"
  test ! -L "$file"
  test "$(stat -c '%u:%g:%a' "$file")" = 1000:1000:600
done
SH
  then
    fail 'Startup changed the ordinary bind or did not create private SQLite and key files.'
  fi
}

bind_permissions() {
  sudo -n sh -eu -c '
    data=$1
    stat -c "%u:%g:%a" -- "$data" "$data/keys" "$data/nomnomcam.db" "$data/.nomnomcam.lock" \
      "$data/identity.lookup.v1" "$data"/keys/key-*.xml
  ' sh "$DOCKER_DATA/nomnomcam/data"
}

start_app() {
  "${runtime[@]}" up --no-build --pull never --wait --wait-timeout 90 nomnomcam > "$run/compose.log" 2>&1 ||
    fail 'The web candidate failed to start and become healthy.'
  container=$("${runtime[@]}" ps -q nomnomcam)
  inspect_runtime
}

assert_stopped() {
  local running
  running=$("${runtime[@]}" ps -q --status running nomnomcam)
  [[ $(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$container") == exited:0 && -z $running ]] ||
    fail 'The synthetic web runtime must be stopped before reading or restoring data.'
}

stop_app() {
  "${runtime[@]}" stop -t 30 nomnomcam > "$run/compose.log" 2>&1 || fail 'The web candidate did not stop cleanly.'
  assert_stopped
}

restart_app() {
  local before after active
  assert_stopped
  before=$(docker inspect --format '{{.State.StartedAt}}' "$container")
  "${runtime[@]}" up --no-build --pull never --no-recreate --no-deps --wait --wait-timeout 90 nomnomcam > "$run/compose.log" 2>&1 ||
    fail "$1"
  active=$("${runtime[@]}" ps -q nomnomcam)
  after=$(docker inspect --format '{{.State.StartedAt}}' "$container")
  [[ $active == "$container" && -n $before && -n $after && $after != "$before" ]] ||
    fail 'The restart did not actually restart the same web container.'
  inspect_runtime
}

audit() {
  docker logs "$container" > "$run/app.log" 2>&1 || fail 'Could not read the isolated application telemetry.'
  node tools/w6/production-probe.mjs audit "$run" "$run/app.log"
}

browser_failure() {
  if ! docker logs "$container" > "$run/app-failure.log" 2>&1; then
    rm -f -- "$run/app-failure.log"
  fi
  python3 -B tools/w6/diagnostics.py "$run/browser.log" "$run/app-failure.log" >&2 2>/dev/null ||
    printf 'W6 browser diagnostics unavailable.\n' >&2
  fail "$engine $1 (raw diagnostics withheld)."
}

for engine in "${engines[@]}"; do
  export DOCKER_DATA="$run/$engine-store"
  create_bind "$DOCKER_DATA"
  start_app
  printf 'Qualifying mounted guest and private diary in %s.\n' "$engine"
  # GLib/WebKit reads the OS CA bundle. Shadow it in this process tree only, then drop privileges.
  # shellcheck disable=SC2024 # The redirected private test log belongs to the runner.
  sudo -n unshare --mount --propagation private bash -euc '
    mount --bind "$1" /etc/ssl/certs
    mount -o remount,bind,ro /etc/ssl/certs
    shift
    uid=$1 gid=$2
    shift 2
    exec setpriv --reuid="$uid" --regid="$gid" --init-groups --no-new-privs "$@"
  ' bash "$run/certs" "$(id -u)" "$(id -g)" env \
    "HOME=$browser_home" "XDG_DATA_HOME=$browser_home/.local/share" "XDG_CONFIG_HOME=$browser_home/.config" \
    "XDG_CACHE_HOME=$browser_home/.cache" "NOMNOMCAM_BROWSER_TMP=$TMPDIR" \
    "W0_URL=$W0_URL" "W3_URL=$W3_URL" "W3_MAILPIT_URL=$W3_MAILPIT_URL" BASE_URL=/nomnomcam \
    "NOMNOMCAM_EXPECTED_BUILD_VERSION=${NOMNOMCAM_EXPECTED_BUILD_VERSION:-dev}" \
    "NOMNOMCAM_EXPECTED_BUILD_REVISION=${NOMNOMCAM_EXPECTED_BUILD_REVISION:-unknown}" \
    "NOMNOMCAM_TEST_BROWSER=$engine" "PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-$repo/apps/client/.browser-cache}" \
    "NODE_EXTRA_CA_CERTS=$ca" "NO_PROXY=$NO_PROXY" \
    "$(command -v node)" --test --test-reporter=tap apps/client/test/web.test.mjs apps/client/test/diary.test.mjs \
    > "$run/browser.log" 2>&1 || browser_failure 'guest/private browser suite failed'
  if ! grep -Eq '^ok [0-9]+ - the exported guest notebook is responsive, keyboard-accessible, and read-only$' "$run/browser.log" ||
     ! grep -Eq '^ok [0-9]+ - the mounted Account shows the private GitHub approval, cancel, connect, and disconnect states$' "$run/browser.log" ||
     ! grep -Eq '^ok [0-9]+ - the private browser diary drafts, logs, corrects and deletes against the real API$' "$run/browser.log" ||
     ! grep -Fxq '# skipped 0' "$run/browser.log"; then
    browser_failure 'did not complete the mounted guest, Account and private diary cases'
  fi
  printf 'Mounted guest and private diary passed in %s.\n' "$engine"
  inspect_lookup_key
  stop_app
  audit
done

export DOCKER_DATA="$run/source"
preflight
[[ $(stat -c '%u:%g:%a' -- "$DOCKER_DATA/nomnomcam/data") == 1000:1000:755 ]] ||
  fail 'The fresh production bind fixture must start as an ordinary 0755 directory.'
start_app
inspect_fresh_permissions
fresh_permissions=$(bind_permissions)
if "${curl_local[@]}" --fail "$W3_URL/health/live" >/dev/null 2>&1; then
  fail 'The disposable TLS certificate was accepted without the test CA.'
else
  [[ $? == 60 ]] || fail 'The negative TLS probe did not fail certificate verification as expected.'
fi
for status in live ready; do
  "${curl_local[@]}" --fail --cacert "$ca" "$W3_URL/health/$status" |
    jq -e --arg status "$status" '. == {status: $status}' >/dev/null
done
node tools/w0-smoke.mjs "$W3_URL"
node tools/w6/production-probe.mjs seed "$run"
inspect_lookup_key
stop_app
restart_app 'The same container/bind did not become healthy after restart.'
[[ $(bind_permissions) == "$fresh_permissions" ]] || fail 'Restart changed persistent storage ownership or modes.'
node tools/w6/production-probe.mjs after-restart "$run"
stop_app
# shellcheck disable=SC2024 # Only tar's read needs privilege; the archive belongs to the runner.
sudo -n tar --create --numeric-owner --file=- --directory="$DOCKER_DATA/nomnomcam" data > "$run/snapshot.tar"
sudo -n python3 -B tools/w6/storage.py snapshot "$DOCKER_DATA/nomnomcam" "$run" "$W6_MANIFEST_DIGEST" "$W6_CANDIDATE_ID"

node_id=$(docker inspect --format '{{.Image}}' "$("${runtime[@]}" ps -q proxy)")
mkdir -m 0700 -- "$run/offline-cli"
env -i PATH="$PATH" HOME="$run/offline-cli" DOCKER_CONFIG="$run/offline-cli" DOCKER_HOST="$endpoint" \
  W6_CANDIDATE_ID="$W6_CANDIDATE_ID" bash tools/w6/offline-inference.sh "$run" "$node_id"

restart_app 'The original bind did not become healthy for the later deletion.'
node tools/w6/production-probe.mjs delete-after-backup "$run"
stop_app
audit

maintenance() {
  assert_stopped
  docker run --rm -i --pull=never --network none --name "$project-maintenance" --user 1000:1000 \
    --cap-drop=ALL --security-opt=no-new-privileges:true --env NomNomCam__DataDirectory=/data \
    --mount "type=bind,source=$DOCKER_DATA/nomnomcam/data,target=/data" \
    "$W6_CANDIDATE_ID" "$1"
}

maintenance --export-deletions < /dev/null > "$run/deletions.json" 2> "$run/maintenance.log" ||
  fail 'Offline deletion export from the stopped source failed.'
export DOCKER_DATA="$run/restored"
mkdir -m 0700 -- "$DOCKER_DATA" "$DOCKER_DATA/nomnomcam"
sudo -n tar --extract --numeric-owner --same-owner --same-permissions --file="$run/snapshot.tar" --directory="$DOCKER_DATA/nomnomcam"
# Model different metadata on a disposable rsync restore, not on the frozen source.
restored_data="$DOCKER_DATA/nomnomcam/data"
sudo -n chmod 0775 -- "$restored_data"
sudo -n chmod 0755 -- "$restored_data/keys"
sudo -n chmod 0640 -- "$restored_data/nomnomcam.db"
sudo -n chmod 0644 -- "$restored_data/identity.lookup.v1" "$restored_data/.nomnomcam.lock"
restored_permissions=$(bind_permissions)
preflight
sudo -n python3 -B tools/w6/storage.py before-replay "$DOCKER_DATA/nomnomcam" "$run" "$W6_MANIFEST_DIGEST" "$W6_CANDIDATE_ID"
maintenance --reapply-deletions < "$run/deletions.json" > "$run/maintenance.log" 2>&1 ||
  fail 'Offline reapplication of the fresh deletion ledger failed.'
sudo -n python3 -B tools/w6/storage.py after-replay "$DOCKER_DATA/nomnomcam" "$run" "$W6_MANIFEST_DIGEST" "$W6_CANDIDATE_ID"
[[ $(bind_permissions) == "$restored_permissions" ]] || fail 'Offline replay changed restored storage ownership or modes.'
source_container=$container
start_app
[[ $container != "$source_container" ]] || fail 'Restore did not start a new container using the fresh bind.'
[[ $(bind_permissions) == "$restored_permissions" ]] || fail 'Startup changed restored storage ownership or modes.'
inspect_lookup_key
node tools/w6/production-probe.mjs after-restore "$run"
stop_app
audit
printf 'W6 production gate passed for OCI manifest %s and runtime %s in %s.\n' \
  "$W6_MANIFEST_DIGEST" "$W6_CANDIDATE_ID" "$W6_BROWSERS"
