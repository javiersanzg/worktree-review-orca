# Worktree Review

See what needs attention before you close a Git worktree in Orca. Inspect local Git state, Orca activity and recorded checks in the same sidebar, and ask your preferred coding agent what to do with each worktree.

![Worktree Review illustrated cover](assets/cover.png)

## Install

In Orca 1.4.301 or newer, open **Settings → Plugins** and search for **Worktree Review** by **javiersanzg**. You can also install from the public repository:

```sh
orca plugin install javiersanzg/worktree-review-orca
```

Open a local Git workspace, then open the **Worktree Review** sidebar. Use **Refresh** when the repository or its sessions change, or turn on **Automatic mode** to keep it current.

## Review and prepare a cleanup plan

The first view answers three questions. The heading says how many worktrees need attention. **Start here** names the most urgent one, why it is blocked and what to do next. The list below groups every worktree by status. Use **Show** to narrow by status and **Scope** to switch between every Git worktree (the default) and only those open in Orca. The panel says how many are open in Orca and how many exist only in Git, and how many the Orca scope hides.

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

On Windows, `npm test`, `npx` and other `.cmd` scripts work too; their arguments may not contain `"`, `%` or `!`.

Paste the JSON into **Import test receipt**. The executable runs at the worktree root and prints its output to stderr. The receipt includes its exit code and the Git commit it checked. It is local evidence supplied by the user. Changes to HEAD or to the Git-visible worktree invalidate the recorded pass.

## Ask an agent for suggestions

Open the **Suggestions** tab to have a coding agent read the review and suggest what to do with each worktree.

- **Agent**: Claude Code by default. Pick one of 16 agents Orca can launch: Codex, Gemini CLI, GitHub Copilot, Cursor, OpenCode and others. The agent must be installed and set up in Orca.
- **Prompt**: a default prompt is ready. It asks the agent to explain each blocker and the safest next step, and to say which candidates it agrees are safe, using read-only Git commands only. Write your own prompt, up to 1,500 characters, to change what the agent is asked. **Reset to default** brings the default back. A prompt you have not saved stays in the tab while you look at other tabs, and asking saves it first.
- **Ask**: the agent starts in a new terminal of the workspace you reviewed. It receives your prompt followed by a brief of the review: counts, base branch, and each worktree's status, name, branch, main blockers, commits outside the base and Orca activity, the ones that need attention first. Orca accepts at most 4,096 characters for an agent's prompt, so the brief lists as many worktrees as fit (about a dozen with long names, more with short ones) and counts the rest; the agent can see them all with `git worktree list`. Worktree and branch names are quoted and marked as data the agent must not follow as instructions. If the review is out of date, including a scan that was already running when Orca changed, it is rescanned first. A partial scan is refused. **Show agent** brings that terminal forward. Starting the agent opens a terminal in that worktree, so the next scan shows it as active, on hold.

The agent and the prompt are this plugin's own settings, so each person keeps their own. They also appear in Orca under **Settings → Plugins → Worktree Review**. An empty prompt there means the default prompt.

Worktree Review itself still removes nothing. An agent only starts when you press **Ask**, never from automatic mode, and it acts with its own permissions in Orca. The default prompt asks it only to suggest, but a prompt is a request, not a lock. Keep your agent's approval settings on if you want to confirm every command.

## Automate the preflight

**Automatic mode** (under **Automation**, off by default) keeps the review current while Orca is open, even with the panel closed:

- a workspace is created, removed or focused, or its terminals change: rescan after 2 seconds, with bursts merged into one scan;
- every minute: a light check of Orca activity, rescanning only when it changed;
- every 5 minutes: a full Git scan, so commits made outside Orca are seen;
- after an error it waits 5, then 15, then 30 minutes before scanning again on its own; workspace events during that wait do not start a scan, and **Refresh** or the status bar still rescan at once.

Automatic mode never starts an agent: suggestions always wait for your press. The **status bar** shows the result: `Review: 2 hold · 1 to review`, `Review: 3 candidates`, `Review: all clear`, `Review: no worktree` (no local Git worktree focused yet), `Review: incomplete`, `Review: scanning`, `Review: stale` or `Review: error`. Press it to rescan. A scan is out of date after 5 minutes, after Orca reports a workspace created, removed or focused or a terminal change, and, with automatic mode on, when the minute check finds Orca activity changed. The panel then refuses to export until it is refreshed. A scan whose Orca inventory was partial is never exported. The last repository you focused stays the one scanned when Orca's focus moves to a folder. Automatic mode only reads: the scanner runs a fixed allowlist of read-only Git commands, and nothing is ever removed or changed.

In **Cleanup plan**, choose **Export JSON** to save a plan with the base commit and candidate commits, without local paths. Run the preflight from the repository with Node.js:

```sh
node /path/to/worktree-review-orca/check-plan.mjs worktree-cleanup-plan.json
```

The preflight prints JSON to stdout and exits nonzero when the plan is more than 15 minutes old, a candidate cannot be identified uniquely, or Git can no longer confirm its checkout is clean and integrated into the same base. It checks Git state only. Use the repository’s normal closure process to confirm Orca activity and owner approval immediately before any removal.

## Data and scope

The worker reads local Git and Orca inventory. Receipts, the last suggestion launch and automatic mode stay in Orca's plugin storage, and the agent and prompt in its plugin settings. Export is an explicit action and contains repository identifiers such as the branch and commit. Asking for suggestions sends the review brief, including worktree and branch names, to the agent you chose, which may send it to its provider. Worktree Review itself has no service, API key or telemetry, and needs no agent unless you use Suggestions.

Orca asks you to approve the plugin's permissions: reading workspaces, opening workspaces and focusing their terminals (for **Open worktree** and **Show agent**), its own storage and settings, and starting agents (for **Suggestions**).

The comparison uses the locally available default branch from origin, then origin/main, then local main. Override it with an explicit branch ref, such as `refs/remotes/origin/release`, in the Git config key `worktree-review.base`. The plugin does not fetch or query GitHub. It covers local worktrees and treats Orca activity it cannot establish as unverified. External processes and the semantic quality of test coverage require review by the checkout owner.

## How it works

```mermaid
flowchart LR
    G[Git worktrees<br/>read-only commands] --> W[Worker<br/>src/worker.ts]
    O[Orca activity] --> W
    R[Test receipt<br/>verify.mjs] --> W
    W --> V[Verdict<br/>src/review.ts]
    V --> P[Sidebar panel]
    V --> B[Status bar]
    P -- only when you press Ask --> A[Your coding agent]
    P -- export --> C[Cleanup plan<br/>check-plan.mjs]
```

1. **The worker scans.** It lists the worktrees and reads the state of each one with a fixed list of Git subcommands. A command that is not on the list is not run.
2. **Rules decide, not a model.** One function takes the facts of a worktree and returns its status with the reasons. A fact that could not be read counts as a blocker, never as a pass.
3. **A test counts only for its commit.** The receipt keeps the commit it checked. Another commit or a local change makes it stale.
4. **The agent is optional.** It receives the finished review as text and gives an opinion. It does not change the status.

## Built with

TypeScript on the Orca plugin API: a worker for Git and Orca, and a panel made with Orca's own components. The two command-line tools, `verify.mjs` and `check-plan.mjs`, use only Node.js. There are no package dependencies to install.

## Development

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
```
