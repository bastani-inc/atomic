---
name: gh-create-pr
description: Open or update a GitHub pull request for the requested changes. Use to check its branch and base, commit and push the requested work, or write the pull request title and body.
metadata:
    internal: true
---

# Create or update a pull request

Use this skill to put the requested changes up for review. It doesn't merge a pull request or make it ready for review without a request.

## Check the destination

1. Run `git status --short` and `git branch --show-current`. If Git reports no branch, stop and ask which branch to use.
2. Check `git remote -v` and `gh auth status`. Identify the repository that receives the pull request and the remote that receives the push. They differ if you use a fork. Check that Git uses a credential that can push to the head repository and that `gh` uses the account you intend for the pull request. Follow the repository's contribution rules before opening a pull request.
3. Use the requested base branch, or look up the receiving repository's default branch. Don't assume a branch name if the lookup fails. For example, run:

   ```sh
   gh repo view "$repo" --json defaultBranchRef --jq .defaultBranchRef.name
   ```

   Set `repo` to the receiving repository in `OWNER/REPO` form. The command prints its default branch name.
4. If you are on the base branch, use a feature branch before committing or pushing. If the base already has local commits, confirm their scope before creating the feature branch. Don't push the base itself.

## Review and publish the branch

1. If the requested changes aren't committed, follow the [commit skill](../gh-commit/SKILL.md). Leave unrelated work untouched.
2. Fetch the verified base from the receiving repository's remote. Then review the complete proposed diff:

   ```sh
   git fetch "$base_remote" "$base"
   git diff FETCH_HEAD...HEAD
   ```

   Set `base_remote` to the local remote name for the receiving repository and `base` to the branch verified earlier. If the fetch fails, stop. Read the diff before writing the title and body.
3. List open pull requests on the head branch:

   ```sh
   gh pr list --repo "$repo" --state open --head "$branch" \
     --json number,url,headRepository,headRepositoryOwner,baseRefName,title,body
   ```

   Set `branch` to the current branch. An empty array after a successful lookup means there is no open pull request for that branch name; a failed lookup doesn't. Verify the head repository and owner before choosing a match because branch names can repeat across forks. If the matching pull request has a different base than expected, confirm the intended base before continuing.
4. Push the verified feature branch with `git push -u "$push_remote" "$branch"`. Set `push_remote` to the remote that owns the head branch. Don't force-push.
5. Write a Conventional Commits title and a body that states the problem, what changed, and the checks you ran. Include migration steps for a breaking change. Link the relevant issue. On an existing pull request, keep valid content and update what's stale.
6. If there is no match, create a draft pull request with the verified head and base:

   ```sh
   gh pr create --repo "$repo" --base "$base" --head "$head" --draft \
     --title "$title" --body-file "$body_file"
   ```

   Set `head` to the branch name for the same repository, or `FORK_OWNER:BRANCH` for a personal fork. Set `title` to the title and `body_file` to the Markdown body file. The command returns the pull request URL. If there is already a verified matching pull request, use `gh pr edit "$number" --repo "$repo" --title "$title" --body-file "$body_file"` instead; `number` is the matching pull request number.
7. Read back the pull request with `gh pr view` and the `url,baseRefName,headRefOid,isDraft` JSON fields. Confirm the base, `headRefOid` against `git rev-parse HEAD`, and the requested draft state. If a push or pull request command fails with an uncertain result, inspect the remote branch and pull request before retrying.
