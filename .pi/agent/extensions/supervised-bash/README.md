# Supervised Bash

A macOS-focused Pi extension that replaces the built-in `bash` tool with a supervised implementation.

## Behavior

- Short commands run in the foreground and return normally.
- `background: true` returns immediately with a job id.
- Foreground commands still running after 30 seconds are promoted automatically.
- `Ctrl+Shift+B` promotes the newest foreground command immediately.
- `/jobs`, `bg_status`, `bg_logs`, and `bg_stop` inspect and control jobs.
- `bg_watch` makes one event-driven wait for process exit while streaming live progress to the TUI, avoiding model polling loops.
- Every command runs in its own process group under a supervisor with a lifeline to Pi.
- Session shutdown and `/reload` terminate all active process groups with `SIGTERM`, then `SIGKILL`.
- If Pi exits unexpectedly, closing the lifeline tells each supervisor to clean up its process group.

Backgrounding changes whether Pi waits; it does not relinquish ownership. Jobs intentionally do not survive the Pi session.

## Configuration

Set these before starting Pi:

- `PI_BASH_PROMOTE_SECONDS`: automatic promotion delay; default `30`.
- `PI_BASH_LOG_SEGMENT_BYTES`: bytes per rolling log segment; default `5242880`. Two segments are retained.
- `PI_BASH_STOP_GRACE_MS`: delay between `SIGTERM` and `SIGKILL`; default `5000`.
- `PI_BACKGROUND_NOTIFICATION_TTL_SECONDS`: lifetime of model-visible completion notices; default `900` (15 minutes).

Per call, `promoteAfter: 0` disables automatic promotion. `notify` controls agent signaling:

- `ui` (default): show only a TUI completion notification, including for failures.
- `next-turn`: queue success or failure details and trailing output for the next user-driven turn.
- `wake`: queue completion as a follow-up and trigger an agent turn.

Model-visible completion notices expire after 15 minutes by default, are deduplicated by job, and are removed from subsequent model context once `bg_status`, `bg_logs`, `bg_watch`, `bg_stop`, or `/jobs` explicitly observes that job. UI-only notifications never enter model context.

Call `bg_watch` once, after other useful work is exhausted, to wait for completion. Omit `timeout` for an indefinite wait; live output is shown through tool updates without returning control to the model. Pass a prior cursor only when resuming after an explicitly bounded watch. Watch cancellation and timeout never stop the underlying job. Legacy `until` and `settleMs` arguments are ignored for compatibility.

Logs and job records are stored under `~/.cache/pi-supervised-bash/<session-id>/` with mode `0600` files. The extension retains 100 completed jobs in memory, removes their files as older entries roll out, and expires completed cache entries after seven days.

## Containment boundary

Normal shell descendants remain in the worker process group and are cleaned up together. Commands must not use `nohup`, `disown`, self-daemonization, or create a new session to escape that group. Strict containment of deliberately escaping processes would require a persistent `launchd` service or stronger OS isolation.
