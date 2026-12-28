#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(git -C "$project_dir" rev-parse --show-toplevel)"
# The checkout's own committed backend, as `infra/state` is: commit it after every apply.
export PULUMI_BACKEND_URL="file://$repo_root/infra/movie-state"
if [[ -n "${CF_PULUMI_HCCS_TOKEN:-}" ]]; then
    export CLOUDFLARE_API_TOKEN="$CF_PULUMI_HCCS_TOKEN"
fi
mkdir -p "$repo_root/infra/movie-state"
cd "$project_dir"
exec pulumi "$@"
