# Agent activity

This extension makes Pi's observable work visible without requiring an abort and provides explicit safe-boundary steering.

## Controls

- `Ctrl+Shift+A` — open the activity overlay.
- `/activity` — open the same overlay, or print a summary outside TUI mode.
- `/check-in` — ask Pi to summarize and pause at the next safe boundary.

The overlay shows the current phase, elapsed time, active tools, and recent completed tool activity. While Pi is reasoning, the footer and cmux status show the latest bounded Markdown heading from Pi's visible thinking stream instead of a generic `Thinking` label. A plain summary is accepted only when the complete thinking block is a single non-code line. Tool activity temporarily takes precedence, then the last thinking status is restored. Thinking status updates are throttled and never persisted by this extension.

It offers four actions:

- **Continue** — close without affecting the run.
- **Check in** — queue a progress summary using Pi's `steer` delivery.
- **Redirect** — enter new direction and deliver it at the next safe boundary.
- **Stop now** — explicitly confirm and abort the active run.

## Privacy and behavior

Activity descriptions are derived from Pi lifecycle events. They may include an allowlisted, shortened file target, but never display or persist prompts, shell commands, search queries, raw tool arguments, credentials, or raw tool output. The optional thinking status is taken only from a standalone heading or one-line visible thinking summary Pi already renders, is truncated to 80 characters, and may mention current work targets. Multiline reasoning body text is never promoted into activity status. The passive view makes no model call and cannot inspect reasoning that the provider does not expose.

While Pi is active, check-ins and redirects use `deliverAs: "steer"`. Pi finishes the current assistant turn and its already-issued tool calls, then receives the message before its next model call. This is distinct from Escape, which aborts the active run, and `Alt+Enter`, which queues a follow-up until all current work finishes.

The extension publishes its current sanitized activity as a native cmux sidebar status using the authenticated Unix socket. It has no `cmux` subprocess fallback. Activity state is session-local and is cleared when Pi settles or the session shuts down.
