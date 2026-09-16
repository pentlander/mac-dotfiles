function jmrg -d "Merge PR on GitHub, clean up bookmark, fetch and rebase" -a rev
    set -q rev[1]; or set rev @

    set -l branch (jj bookmark list -r "$rev" -T 'if(name.starts_with("push-"), name ++ "\n")' | head -1)
    if test -z "$branch"
        echo "No push-* bookmark found on $rev"
        return 1
    end

    set -l repo (jj git remote list | string match -rg '^origin\s+.*github\.com[:/](.*?)(?:\.git)?$')
    set -l change (jj log --no-graph -r "$rev" -T 'change_id.short()')
    set -l pr_url (gh pr view $branch --repo $repo --json url --jq '.url' 2>/dev/null)

    echo "Merging PR for $branch..."
    gh pr merge $branch --squash --repo $repo
    or return 1

    if test -n "$pr_url"; and set -q CMUX_WORKSPACE_ID; and command -q pi-workflow-event
        command pi-workflow-event pr --action merged --repo "$repo" --url "$pr_url" --branch "$branch" --change "$change" >/dev/null 2>&1
    end

    echo "Cleaning up..."
    jj bookmark delete $branch
    or return 1
    jj git fetch -b main -b master
    or return 1
    jj rebase -d 'trunk()' --skip-emptied
    or return 1

    if set -q CMUX_WORKSPACE_ID; and command -q pi-workflow-event
        command pi-workflow-event jj-state --reason rebase >/dev/null 2>&1
    end
end
