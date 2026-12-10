#!/usr/bin/env bash
set -euo pipefail

# Build a clean, self-contained archive for AWS Elastic Beanstalk/EC2.
# Usage: ./scripts/build-aws-deploy.sh [output.zip]
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT="${1:-${ROOT}/../deployments/venuespice-api-tax-reports-$(date -u +%Y-%m-%d).zip}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/venuespice-api-deploy.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cd "$ROOT"
npm ci --omit=dev
npm run build

mkdir -p "$WORK/dist" "$WORK/scripts"
cp -R dist/. "$WORK/dist/"
cp package.json package-lock.json Procfile app.js server.js "$WORK/"
cp -R scripts/. "$WORK/scripts/"
rm -f "$OUTPUT"
mkdir -p "$(dirname "$OUTPUT")"
(cd "$WORK" && zip -qr "$OUTPUT" . -x '*.DS_Store')
shasum -a 256 "$OUTPUT" > "${OUTPUT}.sha256"
echo "Created $OUTPUT"
echo "SHA256 written to ${OUTPUT}.sha256"
