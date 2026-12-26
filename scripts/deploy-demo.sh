#!/usr/bin/env bash
# Puts the keyless demo online with Vercel: the dashboard as static files, and
# its API as one function. Only the files copied below are uploaded.
#   scripts/deploy-demo.sh --build-only   # make .run/site and stop
#   scripts/deploy-demo.sh                # needs `vercel login`
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
SITE=.run/site
OUT=$SITE/.vercel/output
FN=$OUT/functions/api.func
rm -rf "$OUT"
mkdir -p "$OUT/static" "$FN/services/gateway/src" "$FN/deployments"

cp apps/dashboard/{index.html,app.js,style.css,icon.svg} "$OUT/static/"
cp deployments/{cases,live-run,testnet,base-sepolia,solana-devnet}.json "$FN/deployments/"
pnpm -s -C services/gateway exec esbuild src/hosted.ts --bundle --platform=node --target=node22 --format=esm \
  --banner:js="import{createRequire}from'node:module';const require=createRequire(import.meta.url);" \
  --outfile="../../$FN/services/gateway/src/index.mjs" --log-level=warning

cat > "$FN/.vc-config.json" <<'JSON'
{ "runtime": "nodejs22.x", "handler": "services/gateway/src/index.mjs", "launcherType": "Nodejs", "maxDuration": 30 }
JSON
# The same headers that explorer.ts sets on the dashboard.
cat > "$OUT/config.json" <<'JSON'
{
  "version": 3,
  "routes": [
    {
      "src": "/(.*)",
      "headers": {
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer"
      },
      "continue": true
    },
    { "src": "/v1/(.*)", "dest": "/api" },
    { "handle": "filesystem" }
  ]
}
JSON
[ "${1:-}" = --build-only ] && exit 0
cd "$SITE"
[ -f .vercel/project.json ] || vercel link --yes --project "${EVALNET_SITE:-evalnet}"
vercel deploy --prebuilt --prod --yes
