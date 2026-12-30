# Incident runbook

For a host using `relembra/blood`, record the exact executable digest and the
package version separately. Keep connection URLs and process environments out of
incident logs. On `commit-unknown`, reconcile the original operation ID before a
retry. Close every handle before replacing the executable. Revert to the last
verified pair only if it supports the current schema. Never downgrade the database.

For the maintainer. relembra has no servers and holds no user data: what an attacker can reach is
the repository, the npm package, the GitHub releases and the Pages site. Each step below is done
from a device you trust, not the one you suspect.

## A leaked or suspect credential

1. Revoke it first, then look.
   - GitHub: revoke the token at <https://github.com/settings/tokens> (personal access tokens) or
     <https://github.com/settings/applications> (the GitHub CLI's OAuth grant), sign out other
     sessions at <https://github.com/settings/sessions>, and remove unknown SSH keys at
     <https://github.com/settings/keys>.
   - npm: `npm token list`, then `npm token revoke <id>` for every token; publishing needs
     two-factor authentication, so also check the account's 2FA is still on (`npm profile get`).
   - If the GitHub release workflow or its repository may be compromised, list the npm trusted
     publishers with `npm trust list relembra`. Revoke the affected entry with
     `npm trust revoke relembra --id=<trust-id>`. Revoking npm tokens does not remove GitHub's
     publishing access through OIDC.
2. Review what happened: the security log at <https://github.com/settings/security-log>, recent
   pushes and tags (`git ls-remote origin`), releases (`gh release list`), and the package
   (`npm view relembra time dist-tags`).
   - Check unpublished uploads too. Run `npm stage list relembra`, inspect each pending entry
     with `npm stage view <stage-id>`, and reject suspect entries with `npm stage reject <stage-id>`.
     Rejecting a stage requires maintainer 2FA. Compare legitimate stages with the released archive
     as described in [Publication](RELEASE.md#publication) before approving.
3. Put back what changed.
   - A tag, release or branch that is not yours: compare it with the release evidence in
     `docs/eval/release-<version>.md` (commit, tree and asset hashes). Releases are immutable once
     published, so a bad one is deleted and replaced by a new version, never edited.
   - A bad npm version: move the dist-tag back (`npm dist-tag add relembra@<good> beta`), mark it
     (`npm deprecate relembra@<bad> "<reason>"`), and unpublish it if npm's policy still allows
     (`npm unpublish relembra@<bad>`).
   - Restore revoked npm publishing access only after securing the GitHub repository and
     verifying the release workflow. Follow [Publication](RELEASE.md#publication) to restore
     the stage-only trusted publisher.
   - The site: find the last verified Pages commit in the release evidence. On a rollback branch,
     run `git restore --source=<last-verified-sha> --staged --worktree -- site/` and check the site
     assembly inputs against that commit. Open a pull request that keeps the current workflow's
     SHA check. Once the PR is merged and the security gate passes on the resulting `main` commit,
     dispatch Pages with that full SHA:
     `gh workflow run pages.yml --ref main -f sha=<gated-rollback-commit>`. Verify the run's commit
     and the served page against the assembled rollback artifact.
4. If users installed something bad, publish a GitHub security advisory saying which versions,
   what they did, and what to do.

## A lost or stolen laptop

Do every step of the section above for each credential the laptop held (GitHub sessions, SSH
keys, the GitHub CLI's token, npm tokens), then change the account passwords and check the 2FA
recovery settings. A device that can publish keeps its disk encrypted and its screen lock on.
