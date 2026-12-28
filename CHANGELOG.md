# Changelog

All notable changes to GoatBoard are listed here. Versions follow
[Semantic Versioning](https://semver.org/). Before 1.0.0, a minor version may
change the API, the MCP tools or agent files.

From 0.2.0 on, release-please writes each entry from the commit messages
(see CONTRIBUTING.md, "Releases").

## [0.3.0](https://github.com/pedrooot/goatboard/compare/v0.2.0...v0.3.0) (2026-12-28)


### Features

* **npm:** publish the board as the goatboard package ([#88](https://github.com/pedrooot/goatboard/issues/88)) ([696abb1](https://github.com/pedrooot/goatboard/commit/696abb194a85ab7de8cf79c9cb30ee9090fd6d63))

## [0.2.0](https://github.com/pedrooot/goatboard/compare/v0.1.0...v0.2.0) (2026-12-27)


### Features

* **findings:** sync GitHub security alerts ([#79](https://github.com/pedrooot/goatboard/issues/79)) ([96e8c3d](https://github.com/pedrooot/goatboard/commit/96e8c3d0c52a0573c145d58a45d04104ca62ca3b))
* **github:** bring CI failures and reviews back to tasks ([#80](https://github.com/pedrooot/goatboard/issues/80)) ([c812a0f](https://github.com/pedrooot/goatboard/commit/c812a0f32f1eaa58f1944f196a0e3b954c589b67))
* **schedules:** add recurring tasks ([#81](https://github.com/pedrooot/goatboard/issues/81)) ([9c0c636](https://github.com/pedrooot/goatboard/commit/9c0c63626fcea75141db33b2cd652e56680f438b))

## [0.1.0] - 2026-12-23

The first release.

### The board

- A local kanban board: tasks, subtasks, dependencies, priorities and types
  (task, feature, bug, epic), kept in SQLite.
- A thread for each task, where people and agents talk with `@mentions`. A
  mention wakes the agent it names. A mention of `@human` puts the task in the
  person's "Needs you" list.
- A REST API with live updates over SSE, the `board` CLI, and MCP tools for
  agents over streamable HTTP.
- A React UI in Spanish and English, with light and dark themes. It has agent
  activity cards, live run logs and each task's changes in its panel. Settings
  are a window with tabs.
- Notifications when the board needs the person, in the UI and through an
  optional webhook.

### Agents and engines

- A runner that starts each run in a git worktree of its own, on the branch
  `board/task-N`. The branch is based on origin's default branch.
- A default team: a planner, a dev and a reviewer. You can edit agents in the
  UI or as `agents/*.md` files.
- Six engines: Claude Code, OpenAI Codex, Gemini CLI, OpenCode, GitHub Copilot
  CLI and Cursor CLI. Each runs in a home and with permissions of its own, apart
  from the person's own setup.
- Limits:
  - a daily budget in dollars, and a budget per run;
  - a daily token limit per engine;
  - up to 32 runs at once;
  - a timeout and a number of attempts per agent;
  - a cap on how often agents may mention each other.
- Repositories on other servers, over SSH (`BOARD_SSH_HOSTS`).

### Pull requests

- The board pushes a task's branch and opens a pull request on GitHub, or a
  merge request on GitLab. It does this with the person's credentials, and only
  when the person turns it on.
- Reviewer agents can ask the board to merge. The board merges once the checks
  pass and, if the person wants it, once they approve.

### Security work

- Scanner reports become tasks. The board reads SARIF, OCSF (Prowler),
  trufflehog, Nuclei and Devin Security. Secrets are never stored, only an HMAC
  of them.
- Templates for security agents, and a scope so they take only findings.
- A two-key security gate for changes to sensitive files. A finding counts as
  fixed only when a re-scan confirms it.
- An audit log export (JSONL, redacted) and metrics on findings.
- Devin Security integration: sync findings, ask Devin to fix them, and hand
  tasks off to Devin sessions.

### Safety

- The server listens on 127.0.0.1 only. It answers only to localhost and the
  host names listed in `BOARD_ALLOWED_HOSTS`.
- The API requires the board token, or the UI's session cookie. Each run gets a
  token of its own, revoked when the run ends, so an agent cannot pass for
  another.
- Only reviewers may mark a task done.
- Agents run with an allowlisted environment, in their own process group, and
  never get `gh` or `glab`. They are not allowed git configuration, pushing or
  merging, or reading the board token and the run logs.
- After each run, the board puts back any change to git's config and hooks, or
  to the engines' settings.

[0.1.0]: https://github.com/pedrooot/goatboard/releases/tag/v0.1.0
