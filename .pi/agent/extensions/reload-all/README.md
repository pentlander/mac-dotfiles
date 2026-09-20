# Reload Pi across cmux workspaces

- `/reload-all` requests a normal Pi resource reload in idle local Pi sessions
  across every window/workspace of the current cmux instance, then reloads the
  caller if it is eligible.
- `/reload-all status` previews readiness without reloading anything and shows
  the last broadcast report saved on the current branch.

**One-time setup:** run ordinary `/reload` in each already-running Pi session
once to load this extension. Newly started sessions load it automatically.
There is deliberately no terminal-keystroke fallback for older sessions.

## Scope and safeguards

Discovery uses cmux's local Pi resume bindings, not terminal titles or text.
A receiver must also match the workspace, surface, saved session and current
runtime identity. Other shells, browsers, agents, remote sessions, parked/closed
workspaces and separate cmux instances or Pi agent directories are not targets.
Unknown/stale bindings and sessions without the receiver are reported unavailable;
duplicate matching receivers are ambiguous and skipped.

The receiver checks readiness when requested, again inside its command handler,
and after flushing its acknowledgement. It skips:

- active agent work, compaction and queued messages;
- blocking extension UI prompts or an unfinished editor draft;
- running supervised bash jobs (reload would stop them), or unavailable job counts;
- another reload/broadcast already in progress.

Busy sessions are **not queued** for a later surprise reload. Run the command again
when ready. There is no force option, process restart, terminal input injection,
workspace focus change, history rewriting or model request. The receiver uses
Pi's documented command dispatch with `expandPromptTemplates: true`, then the
command-only `ctx.reload()` API. Resource reload is the same as ordinary `/reload`;
it does not upgrade the Pi executable. The internal `reload-peer-…` command is
runtime-specific and inert without a matching receiver request.

Readiness is limited to Pi's public APIs: native built-in pickers and native `!`
shell commands are not covered by the extension-prompt/supervised-job guards.
Close those before broadcasting. This is not a general process/job enumerator.

## Results

`accepted` means the target acknowledged the request, **not** that all its extensions
loaded successfully. A session becoming busy after acknowledgement is still skipped.
The target's normal Pi reload UI reports completion or errors. `unconfirmed` means
an acknowledgement was lost or invalid; the request is never retried automatically.
A failed reload may need an ordinary `/reload` in that target.

The caller saves one `reload-all-report-v1` custom entry containing only a timestamp
and bounded target/status report; it is not model context. `/reload-all status`
can retrieve it after the caller's reload redraws the UI. Reports do not contain
terminal contents, prompts, credentials, environment values or provider data.
If discovery fails, the command does not pretend every workspace was covered.
Failures after delivery explicitly warn that some requests may already be accepted.

## Local transport

Each interactive cmux Pi runtime owns a random Unix socket under a user-owned
0700 `/tmp/pi-reload-<uid>-<scope-hash>` directory. The scope hashes canonical cmux
socket and Pi agent-directory paths; it is not a credential. Socket files are 0600.
No TCP listener, background process, periodic polling or factory-time resource
startup is introduced. Only `session_start` opens the receiver; `session_shutdown`
closes sockets and cancels outstanding receiver requests.

Frames are bounded to 4 KiB, connections to two seconds, receiver connections to
16, and fanout to eight. Inventory bounds are 32 windows, 256 workspaces, 256 Pi
targets and 512 directory entries; exceeding a bound fails explicitly. Stale socket
files are ignored on failed connection, never signalled or automatically deleted.
The channel trusts this OS user, like Pi's extension directory; it is not a sandbox
against another process running as the same user.

## Tests

```sh
node --test .pi/agent/extensions/reload-all/test-*.mjs
```

Tests use real local Unix sockets, a two-window fake cmux inventory and installed
Pi `sendUserMessage`/command-dispatch methods with mocked reload. They cover
read-only preview, identity mismatch, missing/ambiguous receivers, busy/job/draft/
dialog guards, races before/after acknowledgement, concurrent requests, runtime
replacement, startup/shutdown cleanup, filesystem permissions, fragmented Unicode,
invalid/oversized frames, deadlines, fanout and uncertain delivery. No live Pi
workspace is reloaded and no provider is called by the tests.
