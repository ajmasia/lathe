# lathe documentation

**Start with the project page**, `docs/index.html`: what lathe is, how to start on a new or an existing project, the
skills, the commands and the main flows, in English and Spanish. Open it from disk, or serve it on this machine with
`npm run site` (http://127.0.0.1:4173, this machine only). It is self-contained and loads nothing from other sites:
copying `docs/` to any static web server serves it as it is.

These pages describe the current release. `lth help` is always the exact reference for the commands, and
`lth doctor` says what this machine and this repo still need.

| Page | What it covers |
|---|---|
| [Getting started](guide.md) | Set a repo up, take an issue from the grill to a merged pull request, and run tasks in parallel |
| [Install](install.md) | Install, update, uninstall, working from a checkout, and `lth doctor` |
| [Parallel work](parallel.md) | Several tasks at once: the orchestrating and task sessions, tmux, each launcher, notifications, and Orca, T3 Code or Herdr |
| [The knowledge vault](vault.md) | What lathe remembers and where: the agreement, the task's work file, the vault's notes and project wiki, and how they differ from the agent's memory |
| [Configuration](configuration.md) | The user's and the repo's settings, kept outside the repo, and every key lathe reads |
| [Security](security.md) | The read hook, the git guard, the outbound scanner, previews and text written by others |
| [Development](development.md) | Working on lathe itself, its conventions, and how a release is cut |
| [Testing](testing.md) | What deserves a test in lathe, and at which level |
| [Decisions](decisions/README.md) | The decision records: the reasons behind each part |

## How lathe is organised

| Layer | What |
|---|---|
| Skills | One per step of the work, installed for the agent: `lth-setup`, `lth-grill`, `lth-split`, `lth-build`, `lth-deliver`, `lth-orchestrate` and `lth-lint` |
| Hooks | A read hook that guards credential files and git, a session-start hook that tells a session its task and which skill each kind of work goes through, a prompt hook that reminds it of the skill a message asks for, and compaction hooks that hold a compaction while a task builds |
| CLI `lth` | The parts that must not depend on the agent's judgement: state, the gates, the review and the judge, publishing through previews, and git |
| Adapters | One per tracker (GitHub, ClickUp, or an external tool), per forge (GitHub) and per agent (Claude Code) |

A task's work file, state and event log live outside the repo, under your own directories
([ADR 0006](decisions/0006-task-state.md)); nothing of them is ever committed.
