# Host streams (W-233, built 2026-11-06)

Alex, TB-159 (a), 2026-11-06: "Yes, the factory may start host (non-sbx) workers on its own for non-built-rails records, as proposed: one host Claude worker per job, in that repo's workspace and its own worktree, normal brief, reports to a supervisor, standard authority (commit, push, draft PR; never ready, merge or force push); first job W-234."

Alex, 2026-11-09: "I want to remove the mutation tester exclusion. mutation tester work should be allowed to be worked on by the factory. also does the factory have the non-sbx-directly-on-host work capability? We'll need it for mutation tester and built-customer-implementations work." This extends TB-159 to Mutation-tester branches in built-rails and to built-customer-implementations.

This is that "Alex asks" for the host-worker rule in `~/Code/CLAUDE.md` ("don't add a host worker unless Alex asks for one"). It covers only records the factory routes to a host stream.

## How a record gets here

- `config.json` `routing.supervisors` has a stream with `repos` (`{repo name: checkout path}`) and no `worker`.
- Auto-dispatch sends a record to it when the record's `repo` is one of those names, or its branch matches the stream's `branches` pattern (Mutation-tester work inside built-rails, Alex 11-09). Other records never go there, and those never go to an sbx stream.
- The dispatch notice ends "Host stream: spawn this job's worker per <this file>".

## What the host supervisor does per job

Everything on the board is the same as an sbx stream (ack, assign with `--branch`, progress, done, review). Only the worker differs.

1. **Check the checkout first.** `git -C <checkout> status -sb`. Dirty or unexpected state: note it on the record and don't spawn.
2. **Prepare the job's worktree** from the brief's branch and base. For Built Rails, use the repo's existing WorktreeCreate hook (`.claude/hooks/worktree-entered.sh`, JSON input with `cwd` and `name`) and its returned path. For other repos use their worktree setup. Check the worktree path and branch.
3. **Start one worker** in a new tab of the host supervisor's workspace. Create the tab with `herdr tab create --workspace <workspace> --cwd <worktree> --label <task-slug>`. From that same worktree run `node ~/Code/repos/software-factory/bin/host-worker.mjs start <task-slug> <pane-id> [effort]` once the shell is ready. Use the record's effort when set. The launcher starts the agent `config.json` names for `sup: host` (`agent`, default Claude: Alex 12-09, M-8448) with no MCP servers; a Codex worker also gets workspace-write and on-request approvals. Rename the pane to the task slug.
   - **Brief by file** using the worker brief in `~/Code/CLAUDE.md`. Prompt `Supervisor brief from <your label>: read <path> and execute it now`. Confirm a real tool call before recording `started`.
   - Authority: commit, ordinary push, open or update a draft PR. Never ready, merge, force push or request reviewers.
   - Report to: a **report file**, `~/Code/plans/<task slug>-report.md`, named in the brief; the worker writes its final report there (PR, pushed head SHA, condition met) and repeats it as its final message. Your seat has no `SendMessage` or `ListAgents`, so never brief a message route (W-275). The host worker has no board seat; you relay its report with `progress`.
   - When the worker stops, the factory's worker-stop notice wakes you (W-295, 0baa485): read the report file, then its pane if the file is missing.
   - Stopping condition: draft PR open and pushed, report file written, then stop.
4. **Internal review.** It runs on `config.reviewAgent` (Claude). A Claude host worker runs the `internal-review` skill on its draft PR and saves the report. A Codex host worker instead passes `~/Code/plans/standards/internal-review-codex.md`, the PR, base, exact head and acceptance criteria on stdin to `node ~/Code/repos/software-factory/bin/host-worker.mjs review` from its worktree. Save stdout as the review report. This starts a fresh, read-only Codex reviewer. The worker handles fixes and reruns the review on the fix range. The supervisor records the review through its usual gate.
5. **Reap** the worker pane only after its assignment is closed on the factory (`done`, or `done` with `noChange`, or parked with `progress --stage blocked`) and its worktree is removed using the repo’s cleanup hook where present: a started assignment whose pane is gone is a ghost the factory flags (W-692). Spawn fresh for the next job.

## Known limits

- **PRs outside `builtforteams` aren't polled.** The factory's GitHub poll searches `builtforteams` only, so a PR in `alexbatesdev/*` isn't linked by `--branch`. Link it when you record the job: `done` with `pr: <PR URL>` and `head: <pushed sha>`. Merge close, feedback and heal won't watch it.
- **Partly watched.** The worker-stop notice covers a host worker (it is found as the owner of your started assignment, so record `assign --owner <task slug>`). Quiet-worker and recycle notices are sbx-only; read the pane with `herdr agent read <slug> --source recent-unwrapped --lines 80` if a report is overdue.

## Repos

| Repo (record `repo`) | Checkout | Notes |
|---|---|---|
| `built-customer-implementations` | `~/Code/repos/built-customer-implementations` | Added 11-09. Its checkout is often on Alex's branch; worktree off `origin/main` unless the brief says otherwise. |
| `built-rails`, branches `alex/mutation-tester`, `alex/test-quality/mutation-gaps-*` | `~/Code/repos/built-rails-a` | Mutation-tester work (Alex, 11-09). Worktree only, never the shared checkout. Its worker goes in a new tab of your workspace like any other, never the Mutation Tester workspace (Alex's). |
| `teamwork-mini-mcp` | `~/Code/repos/teamwork mini mcp` | origin `alexbatesdev/teamwork-mini-mcp`. As of 11-06 local `main` is 2 commits ahead of origin (b7f9d60 start_task_dev, ab7af7c list_my_tasks), unpushed. Branch off local `main` so they're kept, and say so in the brief and the PR body. |
