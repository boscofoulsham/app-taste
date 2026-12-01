#!/usr/bin/env bash
# Re-runs the checker on every example and refreshes the screenshots used in the README.
# Usage: bash scripts/examples.sh
set -u
cd "$(dirname "$0")/.."
for ex in billing-settings admin-table onboarding-step; do
  for side in before after; do
    out=".app-taste/examples/$ex-$side"
    node bin/app-taste.js check "examples/$ex/$side.html" --out "$out" > "$out.txt" 2>&1
    code=$?
    echo "$ex $side: $(grep '^result:' "$out.txt") (exit $code)"
  done
  cp ".app-taste/examples/$ex-before/default-1280.png" "examples/$ex/screenshots/before-1280.png"
  cp ".app-taste/examples/$ex-after/default-1280.png" "examples/$ex/screenshots/after-1280.png"
  cp ".app-taste/examples/$ex-after/default-375.png" "examples/$ex/screenshots/after-375.png"
done
cp .app-taste/examples/admin-table-after/loading-1280.png examples/admin-table/screenshots/after-loading-1280.png
cp .app-taste/examples/admin-table-after/empty-375.png examples/admin-table/screenshots/after-empty-375.png
cp .app-taste/examples/billing-settings-after/invalid-1280.png examples/billing-settings/screenshots/after-invalid-1280.png
