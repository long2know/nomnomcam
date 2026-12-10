#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

die() { printf '%s\n' "$1" >&2; exit 1; }
: "${W6_CANDIDATE_IMAGE:?Supply the already loaded candidate reference}"
: "${W6_CANDIDATE_ID:?Supply the exact candidate image ID}"
[[ "$W6_CANDIDATE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'W6_CANDIDATE_ID must be the full image ID.'
[[ "${W6_BROWSERS:-}" == chromium,webkit ]] || die 'W5 requires W6_BROWSERS=chromium,webkit.'
if [[ "${W5_PR_SMOKE:-0}" == 1 ]]; then
  [[ -z "${W6_MANIFEST_DIGEST:-}" ]] || die 'PR smoke must not substitute for a release manifest.'
  [[ "${CI:-}" != true || "${GITHUB_EVENT_NAME:-}" == pull_request ]] || die 'Use PR smoke only for a locally built PR candidate.'
else
  [[ "${W6_MANIFEST_DIGEST:-}" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'Supply the W6 candidate manifest digest or explicitly use W5_PR_SMOKE=1.'
fi

actual_id="$(docker image inspect --format '{{.Id}}' -- "$W6_CANDIDATE_IMAGE")"
[[ "$actual_id" == "$W6_CANDIDATE_ID" ]] || die 'The loaded image ID differs from the provided candidate.'
export W6_CANDIDATE_IMAGE

nonce="$(node -p 'require("node:crypto").randomUUID().replaceAll("-", "")')"
work="${W6_WORK_ROOT:-"$root/artifacts"}/w5-${nonce}"
mkdir -p -- "$(dirname -- "$work")"
mkdir -- "$work"
work="$(cd -- "$work" && pwd)"
export W5_FIXTURE_CONTROL="$work/control"
export W5_FIXTURE_USER="$(id -u):$(id -g)"
mkdir -m 700 -- "$W5_FIXTURE_CONTROL" "$work/scratch"
printf 'ready\n' > "$W5_FIXTURE_CONTROL/mode"
export W5_TEST_MODEL="$(node -p 'require("./tools/w5-fixtures/profile.json").model')"
export W5_TEST_THREADS="$(node -p 'require("./tools/w5-fixtures/profile.json").threads')"
export TMPDIR="$work/scratch"
export W5_VISUALS=0

compose=(docker compose --env-file /dev/null --project-directory "$root"
  --project-name "nomnomcam-w5-${nonce}" -f "$root/tools/w5-fixtures/compose.yaml")
cleanup() {
  local result=$?
  trap - EXIT INT TERM
  "${compose[@]}" down --volumes --remove-orphans >/dev/null || result=1
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_fixture() {
  "${compose[@]}" run --rm --no-deps --entrypoint sh app -eu -c \
    'umask 077; head -c 32 /dev/urandom | base64 > /data/identity.key'
  "${compose[@]}" up --no-build --wait --wait-timeout 75
  local container app_port mailpit_port mount
  container="$("${compose[@]}" ps -q app)"
  [[ "$(docker inspect --format '{{.Image}}' "$container")" == "$W6_CANDIDATE_ID" ]] ||
    die 'Compose did not start the supplied image ID.'
  "${compose[@]}" exec -T app sh -eu -c '
    test ! -e /fixture-src
    if [ "${NomNomCam__AI__Profiles__local__Digest+x}" = x ]; then
      echo "W5 requires a local model profile with no configured digest." >&2
      exit 1
    fi
    for executable in node ollama; do
      if command -v "$executable" >/dev/null; then exit 1; fi
    done'
  app_port="$("${compose[@]}" port app 8080)"
  mailpit_port="$("${compose[@]}" port mailpit 8025)"
  [[ "$app_port" == 127.0.0.1:* && "$mailpit_port" == 127.0.0.1:* ]] || die 'Browser and SMTP fixtures must stay on loopback.'
  mount="${BASE_URL:-/nomnomcam}"
  export W5_URL="http://${app_port}${mount%/}"
  export W5_MAILPIT_URL="http://${mailpit_port}"
  curl --silent --show-error --fail --max-time 5 "$W5_URL/health/ready" >/dev/null
  curl --silent --show-error --fail --max-time 5 --retry 8 --retry-connrefused "$W5_MAILPIT_URL/readyz" >/dev/null
}
printf 'Testing candidate %s with isolated W5 fixtures.\n' "$W6_CANDIDATE_ID"

for browser in chromium webkit; do
  # Independent private accounts per browser, without weakening the notebook's network email-code limit.
  start_fixture
  for spec in inference phone-photo kept-photo menu-photo meal-intake model-selection; do
    case "$spec" in
      inference) scenarios=(
        'photo and one-row edit review stay unlogged until one explicit confirmation'
        'meal chat answers from and revises an unapplied photo without writing'
        'floating meal chat moves and resizes without changing the signed conversation'
        'meal conversation copies turns and reviews sourced ranch calories without writing'
        'initial photo macros distinguish estimated and catalog nutrition from an unresolved sauce'
      );;
      phone-photo) scenarios=(
        'phone containers preview one local still and send only that still for matching, signed analysis and explicit keeping'
        'Only an explicit photo venue search uses embedded coordinates and a chosen menu serving replaces one food'
      );;
      kept-photo) scenarios=(
        'kept photos need explicit consent and remain private across sessions and changes'
        'a rejected photo can be dropped explicitly, and attaching later needs its own save'
        'private photo matching is explicit, falls back safely, and reuses the current owned meal'
      );;
      menu-photo) scenarios=('Add Meal menu photo and ranked typed search review an unlogged reference');;
      meal-intake) scenarios=(
        'Add Meal barcode decodes local pixels and adds one USDA label serving only on Use'
        'Add Meal recipe reads photo and pasted text and reviews half of one of four portions'
        'Add Meal restaurant uses published fractional serving nutrition and preserves notebook details'
        'Add Meal name searches offer sourced alternatives and scale only explicitly selected label pieces'
      );;
      model-selection) scenarios=(
        'applying a photo defaults only this meal’s Chat to its exact verified model and payer, not its approval'
        'a rejected photo Apply cannot leave a stale Chat default or redeem an earlier offer'
        'Manual launches the shared meal chat and reviews a complete description before Apply and Log'
        'the local default restores only a verified account’s eligible model and effort for the chosen task and payer'
        'switching Copilot sources isolates model lists, payer consent and signed sessions'
        'one reviewed workflow runs A then B then one signed advisory and hands only B to independently chosen Chat'
        'declining or replacing a workflow photo sends nothing and a local-only run never checks GitHub'
        'a reused A survives a denied workflow B without replay, fallback or advisory'
        'a reviewer-only workflow can be canceled without rerunning two held estimates or accepting a late advisory'
        'one second photo, optional advisory and independently consented text chat use the chosen signed review'
        'canceling an in-flight comparison and disconnecting never replace the photo or revive an old proof'
        'menu and recipe inference require one confirmation while catalog and portion operations stay private'
        'hosted photo comparison excludes duplicate models and retains the signed first review on quota failure'
        'photo diagnostics distinguish preparing the draft from a gateway timeout without resending the photo'
      );;
    esac
    # Keep pipefail: a worker crash still fails even if it already emitted its receipts.
    if ! NOMNOMCAM_TEST_BROWSER="$browser" node --test --test-reporter=tap "apps/client/test/$spec.test.mjs" 2>&1 |
         python3 -B tools/w5-fixtures/check-tap.py "${scenarios[@]}"; then
      die "W5 $spec live acceptance failed on $browser (private diagnostics withheld)."
    fi
  done
  printf 'W5 live acceptance passed on %s.\n' "$browser"
  if [[ "$browser" == chromium ]]; then "${compose[@]}" down --volumes --remove-orphans; fi
done
