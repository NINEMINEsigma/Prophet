Run a shell command from the selected workspace root, subject to the conversation's terminal approval setting. This is a one-shot, non-interactive tool call, not a persistent terminal session. Each call opens a fresh VS Code terminal, captures the output and exit code (when available), and closes the terminal when the call ends. The tool cannot send keystrokes or answer command prompts; shell state does not carry over between calls.

Use commands that finish on their own within the 120-second command timeout. Use non-interactive flags and disable paging: put `--no-pager` before the Git subcommand (e.g. `git --no-pager log -n 20`). For other tools, use non-paging options and limit large outputs instead of piping them to `less` or `more`. Do not launch interactive shells, REPLs, terminal editors, watch tasks, or servers that keep running. If a command needs interactive input, ask the user to run it in their own terminal.

## Parameter `folder`

Optional workspace folder name. Defaults to the active workspace folder.

## Parameter `command`

The shell command to run. It must exit on its own without interactive input.
