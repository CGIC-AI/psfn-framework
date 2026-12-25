#!/usr/bin/env bash
# Run every executable harness regression, plus the distinct Vitest verdict
# suite. These use disposable fixtures; none connects to a live runtime. A
# failing file never hides the files after it: all of them run, and the closing
# line names every one that failed.
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../../.." && pwd)"
cd "$REPO_ROOT"

ran=0
failed=()
run_file() {
  local name="$1"
  shift
  ran=$((ran + 1))
  echo "=== $name"
  "$@" || failed+=("$name")
}

for test_file in "$TEST_DIR"/*.test.mjs; do
  name="$(basename "$test_file")"
  # This one suite imports Vitest; all other harness files run with Node.
  [[ "$name" == "harness-verdicts.test.mjs" ]] && continue
  run_file "$name" node --import tsx "$test_file"
done
run_file harness-verdicts.test.mjs npm exec -- vitest run --config shakedown/harness/vitest.config.mjs

echo "=== $ran harness test files ran, ${#failed[@]} failed: ${failed[*]:-none}"
[[ ${#failed[@]} -eq 0 ]]
