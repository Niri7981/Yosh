#!/bin/bash
# Attach the Yosh owner route to an existing signed-in Crossmint cards reference app.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd -P)"
quickstart="$(cd "${1:?Path to the Crossmint cards quickstart required}" && pwd -P)"
[[ -f "$quickstart/lib/crossmint-env.ts" && -f "$quickstart/lib/verification-appearance.ts" && -f "$quickstart/app/providers.tsx" &&
   -d "$quickstart/node_modules/@crossmint/client-sdk-react-ui" ]] || { echo "Crossmint cards quickstart required" >&2; exit 1; }
page="$quickstart/app/yosh-order/[checkoutId]"
api="$quickstart/app/api/yosh-staging-order"
mkdir -p "$page" "$api"
"$root/node_modules/.bin/esbuild" "$root/scripts/crossmint-staging-page/owner.ts" --bundle --platform=node --target=node24 --format=esm --outfile="$api/owner.mjs"
cp "$root/scripts/crossmint-staging-page/route.js" "$api/route.js"
cp "$root/scripts/crossmint-staging-page/page.jsx" "$page/page.jsx"

cp "$root/scripts/crossmint-staging-page/order.module.css" "$page/order.module.css"
