#!/usr/bin/env bash
# Releases @appcues/agent-sdk from your machine: bumps the version and commits it, publishes to npm,
# then pushes the commit to main and makes the GitHub release (and its tag).
#
# Usage: ./scripts/release.sh <version>     e.g. ./scripts/release.sh 0.2.0
#
# A version with a pre-release part (0.2.0-rc.1) is marked a prerelease on GitHub and published
# under npm's `next` tag, so `npm install @appcues/agent-sdk` keeps getting the last stable one.
set -euo pipefail

cd "$(dirname "$0")/.."

fail() {
  echo "$1" >&2
  exit 1
}

if [ $# -eq 0 ]; then
  echo "Usage: ./scripts/release.sh <version>"
  echo "   ex: ./scripts/release.sh 0.2.0"
  exit 0
fi
newVersion="${1#v}"

# npm: logged in. Listing the org's members needs an org admin, so publish rights are checked by
# npm publish itself.
npmUser=$(npm whoami 2>/dev/null) || fail "You aren't logged in to npm. Run: npm login"

# gh: installed and logged in.
command -v gh >/dev/null 2>&1 || fail "The GitHub CLI is required: brew install gh"
gh auth status >/dev/null 2>&1 || fail "The GitHub CLI isn't logged in. Run: gh auth login"

# On main, clean and up to date with origin.
branch=$(git rev-parse --abbrev-ref HEAD)
[ "$branch" = "main" ] || fail "Releases are made from main. You are on $branch."
[ -z "$(git status --porcelain)" ] || fail "There are uncommitted changes. Commit or stash them first."
git fetch --quiet origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail "main isn't the same as origin/main. Pull or push first."

version=$(node -p 'require("./package.json").version')
[ "$(./scripts/semver.sh "$newVersion" "$version")" = "1" ] ||
  fail "The new version must be greater than the current one ($version)."

# The Unreleased notes become this version's notes, so there must be some.
notes=$(awk '/^## Unreleased/ { inside = 1; next } /^## / { inside = 0 } inside' CHANGELOG.md | sed '/^[[:space:]]*$/d')
[ -n "$notes" ] || fail "CHANGELOG.md has nothing under ## Unreleased. Add this release's notes there first."

prerelease=false
case "$newVersion" in *-*) prerelease=true ;; esac

echo "Releasing @appcues/agent-sdk $version -> $newVersion (prerelease: $prerelease) as npm user $npmUser."
echo "Notes:"
echo "$notes"
read -r -p "Release $newVersion? [y/N] " response
case "$response" in
  [yY] | [yY][eE][sS]) ;;
  *) fail "Not released." ;;
esac

# The tests run on the current version, before anything changes.
npm ci
npm test || fail "The tests failed. Nothing was changed."

# Bump package.json (and the lockfile), the User-Agent version and the changelog heading.
npm version "$newVersion" --no-git-tag-version >/dev/null
NEW_VERSION="$newVersion" node -e '
  const fs = require("node:fs");
  const version = process.env.NEW_VERSION;
  const source = fs.readFileSync("src/version.ts", "utf8");
  const bumped = source.replace(/SDK_VERSION = "[^"]+"/, `SDK_VERSION = "${version}"`);
  if (bumped === source) throw new Error("SDK_VERSION not found in src/version.ts");
  fs.writeFileSync("src/version.ts", bumped);
  const date = new Date().toISOString().slice(0, 10);
  const changelog = fs.readFileSync("CHANGELOG.md", "utf8");
  fs.writeFileSync("CHANGELOG.md", changelog.replace(/^## Unreleased$/m, `## Unreleased\n\n## ${version} (${date})`));
'
npm run --silent check:version

git commit --quiet -am "Release $newVersion"

releaseFlags=()
publishFlags=(--access public)
if [ "$prerelease" = true ]; then
  releaseFlags+=(--prerelease)
  publishFlags+=(--tag next)
fi

# main may have moved during the prompt and the tests. A push rejected after the publish is the
# costly failure, so check again just before it.
git fetch --quiet origin main
[ "$(git rev-parse HEAD^)" = "$(git rev-parse origin/main)" ] ||
  fail "origin/main moved since the release started. Nothing was published; git reset --hard origin/main drops the release commit, then run the release again."

# Publish before the push and the release, so an account that can't publish leaves only a local
# commit.
if ! npm publish "${publishFlags[@]}"; then
  # npm can report a failure for a package the registry accepted, such as on a dropped connection.
  if [ "$(npm view "@appcues/agent-sdk@$newVersion" version 2>/dev/null)" = "$newVersion" ]; then
    fail "npm publish reported a failure, but $newVersion is on npm. Don't publish again or reset: push commit $(git rev-parse HEAD) to main and make the GitHub release $newVersion on that commit${releaseFlags[*]:+ (a prerelease)}, with its notes from CHANGELOG.md."
  fi
  fail "npm publish failed and npm doesn't list $newVersion. Nothing was pushed. Check https://www.npmjs.com/package/@appcues/agent-sdk/v/$newVersion first: if it isn't there, git reset --hard origin/main drops the release commit."
fi

release=$(git rev-parse HEAD)
# If main moved, the published commit is tagged as it is and rebased onto main.
git push --quiet origin main ||
  fail "$newVersion is on npm, but the push to main failed. Don't publish again. Tag the published commit: git push origin $release:refs/tags/$newVersion. Then git pull --rebase origin main && git push origin main, and gh release create $newVersion --verify-tag --title $newVersion${releaseFlags[*]:+ --prerelease}, with its notes from CHANGELOG.md."

# gh makes the tag on the commit just pushed, and the release with the changelog notes.
notesFile=$(mktemp)
trap 'rm -f "$notesFile"' EXIT
echo "$notes" >"$notesFile"
gh release create "$newVersion" --target "$release" --title "$newVersion" --notes-file "$notesFile" ${releaseFlags[@]+"${releaseFlags[@]}"} ||
  fail "$newVersion is on npm and main is pushed, but the GitHub release failed. Finish it: gh release create $newVersion --target $release --title $newVersion${releaseFlags[*]:+ --prerelease}, with its notes from CHANGELOG.md."

echo "Released $newVersion."
