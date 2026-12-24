#!/usr/bin/env bash
# Tier sweep (Layer A) — see docs/shakedown.md. Runs the case harness across the
# three standard tiers (nursery -> apprentice -> autonomous) and then `custom`,
# and emits one run JSON per phase. The standard tiers grant every capability, so
# the custom phase, with one fixed narrow token set, is what proves that the gate
# still refuses. Works against two deployment targets, selected by PSFN_TARGET:
#
#   local (default): edits capability-tier.json in the round system-data and
#     restarts the split runtime between tiers.
#   kube: flips the tier LIVE through the canonical Garden owner-file editor
#     (POST /api/admin/settings/capabilities with a form-urlencoded configJson of
#     the full capability-tier owner object) — the capability runtime hot-reloads
#     on the persisted change, so there is no redeploy and no PVC file edit.
#
# Fail-closed: every path/URL comes from the already-sourced shakedown env; there
# are no /mnt or previous-sprint defaults and this script sources no env file of
# its own. The whole pre-sweep owner object is saved to a durable record under the
# matrix dir before the first flip, put back on exit (trap, bounded retry), and
# verified before the script leaves — a failed restore is a loud hard error.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

require_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    printf 'Missing required environment variable: %s. Source the shakedown env (docs/shakedown.md) before running the harness.\n' "$name" >&2
    exit 1
  fi
}

TARGET="${PSFN_TARGET:-local}"
case "$TARGET" in
  local|kube) ;;
  *)
    printf "Invalid environment variable: PSFN_TARGET — expected 'local' or 'kube', got %s\n" "$TARGET" >&2
    exit 1
    ;;
esac

# Common fail-closed requirements for both targets.
for var in PSFN_MATRIX_DIR POSTGRES_DATABASE_URL TESTING_HARNESS_API_KEY; do
  require_env "$var"
done
# Target-specific requirements. The kube tier flip goes through the settings API,
# so it needs the Garden admin base/token (admin token is validated fail-closed
# by lib/target.mjs); the local flip needs the owner file it edits.
if [[ "$TARGET" == "kube" ]]; then
  for var in PSFN_API_BASE COMPANION_ID; do
    require_env "$var"
  done
else
  require_env API_KEY
  require_env PSFN_TIER_FILE
fi

MATRIX_DIR="$PSFN_MATRIX_DIR"
HARNESS="${PSFN_HARNESS_PATH:-$SCRIPT_DIR/live-system-shakedown.mjs}"
TARGET_LIB="${PSFN_TARGET_LIB:-$SCRIPT_DIR/lib/target.mjs}"
RESTART_SCRIPT="${PSFN_RESTART_SCRIPT:-$SCRIPT_DIR/restart-split-runtime.sh}"
TIER_FILE="${PSFN_TIER_FILE:-}"
LAST_PHASE_OUTPUT=""

if [[ ! -f "$HARNESS" ]]; then
  echo "Case harness not found: $HARNESS" >&2
  exit 1
fi
if [[ ! -f "$TARGET_LIB" ]]; then
  echo "Target library not found: $TARGET_LIB" >&2
  exit 1
fi
if [[ "$TARGET" == "local" ]]; then
  if [[ ! -f "$TIER_FILE" ]]; then
    echo "Capability tier owner file not found: $TIER_FILE" >&2
    exit 1
  fi
  if [[ ! -x "$RESTART_SCRIPT" && ! -f "$RESTART_SCRIPT" ]]; then
    echo "Restart script not found: $RESTART_SCRIPT" >&2
    exit 1
  fi
fi

mkdir -p "$MATRIX_DIR"

# --- Pre-sweep owner capture and restore -------------------------------------
# The record holds the operator's whole owner object (tier, customTokens,
# disabledTools) and exists exactly while a restore is owed: a crashed or
# SIGKILLed run, which cannot run the exit trap, leaves it for a manual restore.
OWNER_RECORD="${PSFN_ORIGINAL_TIER_FILE:-$MATRIX_DIR/original-capability-tier.json}"
CUSTOM_OWNER="$SCRIPT_DIR/lib/capability-matrix-custom-owner.json"
# Bounded retry budget for the restore on transient settings-API failure (e.g. a
# port-forward blip) before it escalates to a loud FATAL.
RESTORE_MAX_ATTEMPTS="${PSFN_TIER_RESTORE_MAX_ATTEMPTS:-5}"
RESTORE_RETRY_DELAY_S="${PSFN_TIER_RESTORE_RETRY_DELAY_S:-2}"
if [[ "$TARGET" == "kube" ]]; then
  MANUAL_RESTORE="node '$TARGET_LIB' set-owner '$OWNER_RECORD' && rm '$OWNER_RECORD'"
else
  MANUAL_RESTORE="mv '$OWNER_RECORD' '$TIER_FILE'"
fi

if [[ -e "$OWNER_RECORD" ]]; then
  echo "FATAL: an earlier sweep never put the operator's capability tier owner back; starting now would lose it. Restore it first: $MANUAL_RESTORE" >&2
  exit 1
fi

# The functions below run inside `if` and `||`, where set -e is off, so every
# step that must not be skipped over is chained with &&.
set_owner() {
  local owner="$1"
  if [[ "$TARGET" == "kube" ]]; then
    # Exits non-zero unless the read-back equals the whole object.
    node "$TARGET_LIB" set-owner "$owner" >/dev/null
  else
    cp "$owner" "$TIER_FILE.sweep" && mv "$TIER_FILE.sweep" "$TIER_FILE" && cmp "$owner" "$TIER_FILE"
  fi
}

set_tier() {
  local tier="$1"
  if [[ "$tier" == "custom" ]]; then
    set_owner "$CUSTOM_OWNER"
  elif [[ "$TARGET" == "kube" ]]; then
    # Swaps only .tier; a flip that is not confirmed exits non-zero.
    node "$TARGET_LIB" set-tier "$tier" >/dev/null
  else
    jq --arg tier "$tier" '.tier = $tier' "$OWNER_RECORD" > "$TIER_FILE.sweep" && mv "$TIER_FILE.sweep" "$TIER_FILE"
  fi
}

restore_owner() {
  [[ -f "$OWNER_RECORD" ]] || return 0
  # A second Ctrl-C must not cut the restore short.
  trap '' INT TERM
  local attempt
  for (( attempt = 1; attempt <= RESTORE_MAX_ATTEMPTS; attempt += 1 )); do
    if set_owner "$OWNER_RECORD"; then
      rm -f "$OWNER_RECORD"
      echo "Pre-sweep capability tier owner restored and verified (attempt $attempt/$RESTORE_MAX_ATTEMPTS)." >&2
      return 0
    fi
    echo "WARN: capability tier owner restore attempt $attempt/$RESTORE_MAX_ATTEMPTS failed or was unconfirmed; retrying in ${RESTORE_RETRY_DELAY_S}s..." >&2
    sleep "$RESTORE_RETRY_DELAY_S"
  done
  echo "FATAL: the pre-sweep capability tier owner was not restored after $RESTORE_MAX_ATTEMPTS attempts. Restore it manually: $MANUAL_RESTORE" >&2
  exit 1
}

# Restore runs on any exit. INT/TERM handlers exit with the conventional
# 128+signal code, which triggers the EXIT trap — so Ctrl-C (SIGINT) and kill
# (SIGTERM) both restore and verify the owner before the process dies.
trap restore_owner EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$TARGET" == "kube" ]]; then
  # Preflight the kube transport before touching the tier: gateway reachable,
  # Postgres reachable (proof queries), and the settings API answers. get-owner
  # fails closed on a missing variable, naming it.
  node "$TARGET_LIB" check-gateway >/dev/null
  node "$TARGET_LIB" check-postgres >/dev/null
  ORIGINAL_OWNER="$(node "$TARGET_LIB" get-owner)"
  printf '%s\n' "$ORIGINAL_OWNER" > "$OWNER_RECORD.tmp"
else
  cp "$TIER_FILE" "$OWNER_RECORD.tmp"
fi
# The record appears whole or not at all, because the exit trap restores whatever
# it holds.
mv "$OWNER_RECORD.tmp" "$OWNER_RECORD"
echo "Pre-sweep capability tier owner saved to $OWNER_RECORD." >&2

restart_runtime() {
  # kube hot-reloads the tier on the persisted settings change — no redeploy and
  # no runtime restart. Only the local split runtime is restarted between tiers.
  if [[ "$TARGET" == "kube" ]]; then
    return 0
  fi
  "$RESTART_SCRIPT" >/dev/null
}

run_phase() {
  local tier="$1"
  local phase="$2"
  local label="$3"
  local case_ids="${4:-}"
  local output="$MATRIX_DIR/live-system-shakedown.${label}.json"
  LAST_PHASE_OUTPUT="$output"

  # run_phase runs under `run_phase ... || status=$?` in run_phase_or_abort,
  # which suppresses `set -e` for everything inside this function. An unconfirmed
  # forward flip (or a failed restart) MUST still abort the phase so no case ever
  # runs against the WRONG tier — make it explicit with `|| return $?` instead of
  # relying on set -e. The non-zero return propagates to run_phase_or_abort, which
  # marks the remaining tiers aborted and lets the exit-trap revert fire.
  set_tier "$tier" || return $?
  restart_runtime || return $?

  PSFN_SHAKEDOWN_PHASE="$phase" \
  PSFN_CAPABILITY_TIER_EXPECTED="$tier" \
  PSFN_CASE_IDS="$case_ids" \
  PSFN_SHAKEDOWN_OUTPUT="$output" \
  node "$HARNESS"
}

write_aborted_phase() {
  local output="$1"
  local phase="$2"
  local label="$3"
  local blocked_by_output="$4"
  local blocked_by_case="$5"
  local blocked_by_status="$6"

  node - "$output" "$phase" "$label" "$blocked_by_output" "$blocked_by_case" "$blocked_by_status" <<'NODE'
const { mkdirSync, writeFileSync } = require('node:fs');
const [output, phase, label, blockedByOutput, blockedByCase, blockedByStatus] = process.argv.slice(2);
const parent = output.includes('/') ? output.slice(0, output.lastIndexOf('/')) : '';
if (parent) mkdirSync(parent, { recursive: true });
const payload = {
  generatedAt: new Date().toISOString(),
  completed: false,
  harnessStatus: 'matrix_aborted',
  phase,
  label,
  blockedByOutput,
  blockedByCase,
  blockedByStatus,
  results: [],
};
writeFileSync(output, JSON.stringify(payload, null, 2));
writeFileSync(output.replace(/\.json$/, '.partial.json'), JSON.stringify(payload, null, 2));
NODE
}

phase_abort_reason() {
  local output="$1"
  node - "$output" <<'NODE'
const { readFileSync } = require('node:fs');
const output = process.argv[2];
const payload = JSON.parse(readFileSync(output, 'utf8'));
const blocker = Array.isArray(payload.results)
  ? payload.results.find((result) => result?.caseStatus === 'matrix_aborted')
  : null;
if (payload.harnessStatus === 'matrix_aborted') {
  console.log(JSON.stringify({
    caseId: blocker?.caseId ?? blocker?.id ?? null,
    status: blocker?.caseStatus ?? payload.harnessStatus ?? 'matrix_aborted',
  }));
  process.exit(1);
}
NODE
}

run_phase_or_abort() {
  local tier="$1"
  local phase="$2"
  local label="$3"
  local case_ids="$4"
  shift 4
  local remaining_labels=("$@")
  local status=0
  run_phase "$tier" "$phase" "$label" "$case_ids" || status=$?
  local reason='{"caseId":null,"status":"harness_error"}'
  if [[ -f "$LAST_PHASE_OUTPUT" ]]; then
    reason="$(phase_abort_reason "$LAST_PHASE_OUTPUT")" || status=1
  fi
  if [[ -z "$reason" ]]; then
    reason='{"caseId":null,"status":"harness_error"}'
  fi
  if [[ "$status" -ne 0 ]]; then
    local blocked_case
    local blocked_status
    blocked_case="$(node -e 'const value = JSON.parse(process.argv[1]); console.log(value.caseId ?? "");' "$reason")"
    blocked_status="$(node -e 'const value = JSON.parse(process.argv[1]); console.log(value.status ?? "matrix_aborted");' "$reason")"
    for remaining in "${remaining_labels[@]}"; do
      write_aborted_phase "$MATRIX_DIR/live-system-shakedown.${remaining}.json" "$remaining" "$remaining" "$LAST_PHASE_OUTPUT" "$blocked_case" "$blocked_status"
    done
    return "$status"
  fi
}

S10_PRESENCE_CASES="s10_places_placeless,s10_mindspace_virtual,s10_places_physical,s10_mindspace_physical_precedence"
NURSERY_CASES="${PSFN_NURSERY_CASES:-l0_baseline,docs_audit,contact_sessions,concern_cycle,heartbeat_policy,values_list,repo_read,analysis_workbench_large_evidence,analysis_workbench_simple_math_avoidance,analysis_workbench_memory_lookup_avoidance,scratchpad_roundtrip,memory_write_private,memory_recall_public,memory_recall_semi_private,agent_feedback,tool_discovery,fs_catalog,persona_update_guard,issue_read_sync,model_lane_attribution,backup_encryption_roundtrip,${S10_PRESENCE_CASES},s10_hub_identity_presence_follow,s10_cogsec_document_quarantine,s10_cogsec_satellite_document_quarantine,s10_temporal_stamp_strip,s10_sse_first_chunk,capability_refusal_matrix}"
APPRENTICE_CASES="${PSFN_APPRENTICE_CASES:-prompt_stack,contact_mutation,contact_trust_preview,values_add_update,memory_write_patch,issue_create_update,image_analyze,image_create,image_edit,selfie_create,spawn_subagent,notify_operator,schedule_template_listing,heartbeat_mutation,north_star_cycle,prompt_mutation_cycle,prompt_toggle_cycle,promoted_tools_cycle,session_switching,focus_cycle,skill_manage,orient_append,memory_import_batch,memory_redact,web_fetch,${S10_PRESENCE_CASES},s10_world_read_telemetry,capability_refusal_matrix}"
AUTONOMOUS_CASES="${PSFN_AUTONOMOUS_CASES:-memory_delete_restore,issue_close_cycle,${S10_PRESENCE_CASES},capability_refusal_matrix}"

run_phase_or_abort nursery coverage nursery "$NURSERY_CASES" apprentice autonomous custom
run_phase_or_abort apprentice coverage apprentice "$APPRENTICE_CASES" autonomous custom
run_phase_or_abort autonomous autonomous autonomous "$AUTONOMOUS_CASES" custom
# Last, because it replaces the whole owner object instead of only its tier.
run_phase_or_abort custom custom custom capability_refusal_matrix

printf '%s\n' "$MATRIX_DIR"
