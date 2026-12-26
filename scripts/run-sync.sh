#!/bin/sh
# Run by grocery-list-sync.service from ~/.local/grocery-list/.
# Pull, sync Notion -> public/list.json, commit + push only if it changed.
set -eu
HERE=$(dirname "$(readlink -f "$0")")
. "$HERE/config"
cd "$HERE/repo"

# The rebase fallback replays a commit that an earlier run failed to push.
git pull --ff-only --quiet || git pull --rebase --quiet || {
  git rebase --abort 2>/dev/null || true
  # The list was also published another way since. It is generated, so drop our unpushed copy and
  # sync again, but only if nothing else is waiting here.
  [ "$(git diff --name-only '@{u}...HEAD')" = "public/list.json" ] && [ -z "$(git status --porcelain)" ] || exit 1
  git reset --hard --quiet '@{u}'
}
"$NODE_BIN" "$HERE/sync.mjs"

git add public/list.json
week=$("$NODE_BIN" -e 'console.log(JSON.parse(require("fs").readFileSync("public/list.json", "utf8")).week_start)')
if ! git diff --cached --quiet -- public/list.json; then
  git commit --quiet -m "chore: sync list (week $week)" -- public/list.json
fi
# Compare with the remote, not the index: a commit whose push failed earlier
# leaves nothing to commit but still has to be published.
if [ "$(git rev-list --count '@{u}..HEAD')" -eq 0 ]; then
  echo "list.json unchanged; nothing to push"
  exit 0
fi
git push --quiet
echo "pushed list.json for week $week"
