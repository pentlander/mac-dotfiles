# Emit sanitized repository-state events for a sibling Pi session in the same
# cmux workspace. Never persist or forward the original command line.
function __pi_workflow_events_postexec --on-event fish_postexec
    set -l command_status $status

    if test $command_status -eq 0; and set -q CMUX_WORKSPACE_ID; and command -q pi-workflow-event
        set -l command_line (string trim -- "$argv[1]")
        set -l matched (string match -r '^(?:command[[:space:]]+)?jj[[:space:]]+(abandon|absorb|bookmark|describe|edit|new|rebase|restore|split|squash|undo)(?:[[:space:]]|$)' -- "$command_line")
        if test (count $matched) -ge 2
            command pi-workflow-event jj-state --reason "$matched[2]" >/dev/null 2>&1
        end
    end

    return $command_status
end
