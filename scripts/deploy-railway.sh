#!/usr/bin/env bash
# Upload only the runtime sources to the explicitly selected Railway service. Check the deployment status after upload.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${RAILWAY_PROJECT_ID:?Set RAILWAY_PROJECT_ID to your Railway project ID}"
: "${RAILWAY_ENVIRONMENT_ID:?Set RAILWAY_ENVIRONMENT_ID to your Railway environment ID}"
: "${RAILWAY_SERVICE_ID:?Set RAILWAY_SERVICE_ID to your Railway service ID}"
version=$(node -p 'require("./package.json").version')
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cp -R public server vendor package.json package-lock.json README.md start.sh .dockerignore "$dir/"
mkdir "$dir/scripts"
cp scripts/{admin-handoff,ops-smoke,railway-entry,pre-upgrade-backup}.js "$dir/scripts/"
cp Dockerfile.railway "$dir/Dockerfile"
cd "$dir"
railway up --detach --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT_ID" --service "$RAILWAY_SERVICE_ID" -m "Tide Chat v$version"
