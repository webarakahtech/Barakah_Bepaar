# Barakah Bepaar collaboration

Santosh owns feature/santosh-* and final acceptance. ASIK1506 owns fix/v1.21.0-security-branch-isolation. abid2457 owns feature/abid-phase4-electron-foundation. Use integration/* for combined testing. Coordinate API, sync, manifest, lockfile and version edits. Never rewrite another developer's work.

Push your branch, integrate the latest `main`, and open a pull request to `main`. A successful `verify` CI check and resolved review conversations are required before merging. Collaborator reviews are optional. Independent technical testing and recorded evidence support the owner's acceptance decision. Review workflow diffs and actual logs. Santosh makes the final merge decision and is the only person who merges. No direct pushes to `main`. Production publication requires separate authorization from Santosh.

## Owner release checklist

After governance acceptance, confirm the default branch workflow is dispatch-only with read permissions and no publishing step before enabling it. Keep deployment credentials outside Actions. Never rerun a historical publisher.

1. Record full accepted main SHA, combined acceptance, successful main push QA URL and current production SHA. Only one release at a time. Confirm Hostinger still tracks this repository's production branch at the intended web root, its deployment mode and preservation of server-only config and uploads. Stop on uncertainty. Back up hosting files and verify schema compatibility separately.
2. Santosh dispatches Prepare Hostinger release candidate from main with accepted_sha equal to that full SHA. Verify the run identity, QA job, version and checksum in its summary. Download candidate-SHA and unzip into a fresh empty folder. Keep the release record outside the web root.
3. In Git Bash or Linux with owner authentication, start in that folder. Set SOURCE, PREVIOUS and DIGEST to the independently recorded full main SHA, production SHA and run-summary SHA-256. Inspect archive paths before extraction. Reject absolute paths, traversal, .git entries, links, credentials or unexpected files. Run in a fresh shell.

```bash
set -euo pipefail
repo=https://github.com/webarakahtech/Barakah_Bepaar.git
test "$(sha256sum candidate.tar.gz | cut -d' ' -f1)" = "${DIGEST:?}"
sha256sum -c candidate.sha256
grep -F "Source ${SOURCE:?} | version " release.txt
tar -tvzf candidate.tar.gz
# Stop here for archive inspection. Continue only after approval.
git clone --single-branch --branch production "$repo" payload
cd payload
test "$(git rev-parse HEAD)" = "${PREVIOUS:?}"
git rm -r -- .
tar -xzf ../candidate.tar.gz
test -f index.html && test -d api && test -d assets
test ! -e api/config.php
git -c core.autocrlf=false add -f -A -- .
git diff --cached --stat
git diff --cached --name-status
# Inspect changes and hidden files. Stop on unexplained changes.
git commit -m "Release $SOURCE" -m "$(cat ../release.txt)" -m "SHA256 $DIGEST"
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$SOURCE"
test "$(git ls-remote origin refs/heads/production | cut -f1)" = "$PREVIOUS"
git push origin HEAD:refs/heads/production
test "$(git rev-parse HEAD)" = "$(git ls-remote origin refs/heads/production | cut -f1)"
git rev-parse HEAD
```

4. Record UTC time, approver, source, version, QA and candidate URLs, digest, previous and new artifact SHAs, Hostinger deployment log and outcome. If manual hosting is configured, use the existing approved hosting procedure once. Check HTTPS, expected version, static assets, login, read-only API, Admin and POS without transactions. Do not mark success on Git push alone.
5. On failure freeze releases. Confirm the deployed revision, compatibility with current data and separate rollback approval. In a clean current production clone verify HEAD equals the failed single release commit and its parent equals the recorded good artifact. Run `git revert --no-edit HEAD`, check the resulting tree matches the good commit with `git diff --exit-code GOOD_SHA HEAD`, then `git push origin HEAD:refs/heads/production`. Recheck hosting and record the new SHA and outcome. Never force-push, reset shared history or roll back data automatically.
