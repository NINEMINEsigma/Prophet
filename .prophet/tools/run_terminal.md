Run a shell command from the workspace root using the conversation's terminal approval setting. Returns the command's exit code and output. Use for builds, tests and other project commands.

## Parameter `folder`

Optional workspace folder name. Defaults to the active workspace folder.

## Parameter `command`

Run non-interactively. Disable pagers (e.g. git --no-pager diff); never pipe to less or more. Narrow large output by path or line count instead.
