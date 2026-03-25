---
description: Generate a jj change description from the current diff
---
Run `jj diff` to see the current changes, then write a concise, meaningful description and apply it with `jj desc -m '<title>\n\n<description>'`. Always include both a title and a description body. The title should be descriptive and clearly summarize what the change does. Don't use conventional commit prefixes like "feat:", "fix:", "refactor:", etc. The description body should explain what changed and why in more detail, separated from the title by a blank line.
