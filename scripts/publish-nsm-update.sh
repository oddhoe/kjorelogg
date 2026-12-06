#!/usr/bin/env bash
# Only called by the approved main-branch workflow, after tests and backup upload.
set -euo pipefail
bundle=docs/nsm-zones.geojson
report_dir="$RUNNER_TEMP/nsm-source-report"
candidate="$RUNNER_TEMP/nsm-candidate.geojson"
phase=preflight
finish() {
  local rc=$?
  printf 'Publiseringsfase: %s (exit %s)\n' "$phase" "$rc" >> "$report_dir/publication.log"
  printf '\nPublisering: `%s` (exit %s). Se publication.log.\n' "$phase" "$rc" >> "$report_dir/report.md"
  python -B - "$report_dir/update.json" "$phase" "$rc" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
plan = json.loads(p.read_text())
plan["publication"] = sys.argv[2]
plan["publicationExitCode"] = int(sys.argv[3])
plan["published"] = plan["publication"] == "pages_verified" and plan["publicationExitCode"] == 0
p.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
  return "$rc"
}
trap finish EXIT
[[ "$GITHUB_REPOSITORY" == oddhoe/kjorelogg && "$GITHUB_REF" == refs/heads/main ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$GITHUB_SHA" ]]
git diff --exit-code HEAD --
python -B - "$bundle" "$candidate" "$report_dir/update.json" <<'PY'
import hashlib, json, sys
from pathlib import Path
bundle, candidate, plan = map(Path, sys.argv[1:])
p = json.loads(plan.read_text())
assert p['exitCode'] == 0 and p['decision'] in ('metadata_only', 'geometry_update')
assert hashlib.sha256(bundle.read_bytes()).hexdigest() == p['previousSha256']
assert hashlib.sha256(candidate.read_bytes()).hexdigest() == p['candidateSha256']
PY
# Do not change site configuration. Refuse to push unless the existing site
# actually publishes main:/docs using branch-based Pages.
api="repos/$GITHUB_REPOSITORY/pages"
gh api "$api" --jq '.build_type + " " + .source.branch + " " + .source.path' | grep -Fx 'legacy main /docs'
# A Pages build publishes the entire source folder, not just one file.
# Refuse when another site change is pending or a build is in progress/failed.
latest=$(gh api "$api/builds/latest" --jq '.status + " " + .commit')
[[ "$latest" =~ ^built[[:space:]]([0-9a-f]{40})$ ]]
built_sha=${BASH_REMATCH[1]}
if ! git cat-file -e "$built_sha^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 origin "$built_sha"
fi
git diff --exit-code "$built_sha" HEAD -- docs ':(exclude)docs/nsm-zones.geojson'
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$GITHUB_SHA" ]]
phase=commit_prepared
cp "$candidate" "$bundle"
[[ "$(git diff --name-only HEAD --)" == "$bundle" ]]
git diff --check -- "$bundle"
git add -- "$bundle"
[[ "$(git diff --cached --name-only)" == "$bundle" ]]
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit -m 'NSM: verified daily source update'
# No force push: concurrent commits fail instead of overwriting other work.
gh auth setup-git
phase=push_attempted
git push origin HEAD:refs/heads/main
phase=repository_updated
printf 'Commit: %s\n' "$(git rev-parse HEAD)" >> "$report_dir/publication.log"
# GITHUB_TOKEN pushes do not trigger a branch-based Pages build automatically.
# Explicitly request one and independently verify the served file.
# Do not request a build if a concurrent manual change has advanced main.
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$(git rev-parse HEAD)" ]]
gh api --method POST "$api/builds" > "$report_dir/pages-build.json"
phase=pages_build_requested
for attempt in $(seq 1 24); do
  if curl --fail --silent --show-error --location --max-time 10 \
      --header 'Cache-Control: no-cache' \
      "https://oddhoe.github.io/kjorelogg/nsm-zones.geojson?check=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$attempt" \
      -o "$RUNNER_TEMP/nsm-published.geojson" && cmp -s "$candidate" "$RUNNER_TEMP/nsm-published.geojson"; then
    phase=pages_verified
    exit 0
  fi
  sleep 15
done
printf 'Published file not verified; repository commit retained for review or next run.\n' >> "$report_dir/publication.log"
exit 1
