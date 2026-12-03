#!/usr/bin/env bash
# Re-runs the checker on every example and refreshes the screenshots used in the README.
# Usage: bash scripts/examples.sh
# Output goes to the default folders, e.g. .app-taste/examples-admin-table-before/, and the
# printed reports to .app-taste/logs/.
set -u
cd "$(dirname "$0")/.."
for ex in billing-settings admin-table onboarding-step; do
  for side in before after; do
    log=$(node bin/app-taste.js check "examples/$ex/$side.html" 2>&1)
    code=$?
    mkdir -p .app-taste/logs
    printf '%s\n' "$log" > ".app-taste/logs/$ex-$side.txt"
    echo "$ex $side: $(printf '%s\n' "$log" | grep '^result:') (exit $code)"
  done
  out=".app-taste/examples-$ex"
  cp "$out-before/default-1280.png" "examples/$ex/screenshots/before-1280.png"
  cp "$out-after/default-1280.png" "examples/$ex/screenshots/after-1280.png"
  cp "$out-after/default-375.png" "examples/$ex/screenshots/after-375.png"
done
cp .app-taste/examples-admin-table-after/loading-1280.png examples/admin-table/screenshots/after-loading-1280.png
cp .app-taste/examples-admin-table-after/empty-375.png examples/admin-table/screenshots/after-empty-375.png
cp .app-taste/examples-billing-settings-after/invalid-1280.png examples/billing-settings/screenshots/after-invalid-1280.png
