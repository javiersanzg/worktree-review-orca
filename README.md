# Worktree Review

See what needs attention before you close a Git worktree in Orca. Inspect local Git state, Orca activity and recorded checks in the same sidebar.

![Worktree Review illustrated cover](assets/cover.png)

## Install

In Orca 1.4.301 or newer, open **Settings → Plugins** and search for **Worktree Review** by **javiersanzg**. You can also install from the public repository:

```sh
orca plugin install javiersanzg/worktree-review-orca
```

Open a local Git workspace, then open the **Worktree Review** sidebar. Use **Refresh** when the repository or its sessions change.

## Review and prepare a cleanup plan

The first view answers three questions. The heading says how many worktrees need attention. **Start here** names the most urgent one, why it is blocked and what to do next. The list below groups every worktree by status. Use **Show** to narrow by status and **Scope** to switch between worktrees open in Orca and every Git worktree. The panel says how many Git worktrees the Orca scope hides.

Select a worktree to read its blockers first, then the evidence behind them, then the next step and its actions. Use the arrow beside the position counter to move to the next worktree in the current list.

- **Hold** flags local changes, a Git operation, ignored artifacts or activity that needs checking.
- **Review** flags an unproven integration or missing, stale or incomplete test evidence.
- **Candidate** means the last scan found a clean, integrated checkout, explicit inactivity in Orca and a matching test receipt.
- **Protected** covers the primary checkout and the base branch.

The **Cleanup plan** lists candidates and lets you save a Markdown review for your team's cleanup process. Without candidates, it says how many worktrees are on hold or waiting for review. When Orca changes after a scan, the panel marks it out of date and disables export and receipt import until you refresh. The panel leaves worktrees and branches in place. Re-check the current state and confirm the owner has released a checkout before removing it.

### Record a test

From a clean worktree, use the recorder bundled with the source checkout:

```sh
node /path/to/worktree-review-orca/verify.mjs -- python -m unittest
```

Paste the JSON into **Import test receipt**. The executable runs at the worktree root and prints its output to stderr. The receipt includes its exit code and the Git commit it checked. It is local evidence supplied by the user. Changes to HEAD or to the Git-visible worktree invalidate the recorded pass.

## Automate the preflight

Enable **Refresh on Orca workspace changes** under **Automation** to re-scan while the panel is visible when the focused workspace or its terminal list changes. Use **Refresh** after Git-only changes, such as commits made outside Orca.

In **Cleanup plan**, choose **Export JSON** to save a plan with the base commit and candidate commits, without local paths. Run the preflight from the repository with Node.js:

```sh
node /path/to/worktree-review-orca/check-plan.mjs worktree-cleanup-plan.json
```

The preflight prints JSON to stdout and exits nonzero when the plan is more than 15 minutes old, a candidate cannot be identified uniquely, or Git can no longer confirm its checkout is clean and integrated into the same base. It checks Git state only. Use the repository’s normal closure process to confirm Orca activity and owner approval immediately before any removal.

## Data and scope

The worker reads local Git and Orca inventory. Receipts stay in Orca's plugin storage. Export is an explicit action and contains repository identifiers such as the branch and commit. There is no service, API key, agent requirement or telemetry.

The comparison uses the locally available default branch from origin, then origin/main, then local main. Override it with an explicit branch ref, such as `refs/remotes/origin/release`, in the Git config key `worktree-review.base`. The plugin does not fetch or query GitHub. It covers local worktrees and treats Orca activity it cannot establish as unverified. External processes and the semantic quality of test coverage require review by the checkout owner.

## Development

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
```
