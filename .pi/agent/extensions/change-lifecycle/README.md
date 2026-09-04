# Buildkite change lifecycle monitor

The `/watch` command monitors Buildkite builds for a GitHub pull request and follows the change through merge, post-merge Buildkite, and the configured observability soak.

## Prerequisites

Both CLIs must be authenticated:

```sh
gh auth login
bk auth login --scopes 'read_user read_organizations read_pipelines read_builds write_builds read_agents read_artifacts read_clusters read_teams read_build_logs'
bk auth switch <organization>
```

These Buildkite scopes are required for organization and pipeline discovery, build monitoring and retries, agent context, artifacts, clusters and teams, and failed-job log retrieval. The active Buildkite organization is used when finding builds by commit SHA.

## Commands

- `/watch [pr-number]` — monitor Buildkite builds for the current or specified PR.
- `/watch-status` — show the current phase and build counts.
- `/watch-stop` — stop monitoring.
- `/watch-merge [sha]` — start directly at post-merge Buildkite monitoring.
- `Ctrl+Shift+W` — expand or minimize the monitor widget.

## Agent invocation

The agent can start the same monitor with the `buildkite_watch` tool. It supports `start`, `status`, and `stop` actions. After starting the monitor, the agent must not poll it: the extension performs its own Buildkite polling and reports completion or failure.

Buildkite failures are triaged from failed jobs and, when needed, bounded job logs. Flaky retries use Buildkite rebuilds. When a commit is rebuilt, only the newest build for each pipeline is considered.
