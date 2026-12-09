Delegate a self-contained task to a registered subagent. Include all necessary context and use its returned findings.

## Parameter `folder`

Optional workspace folder name. Defaults to the active workspace folder.

## Parameter `mode`

Use blocking (default) when the next step needs the result. Use background to receive a task ID immediately and continue independent work. Background tasks may queue if the concurrency limit is reached. Call wait_subagent when ready to use its result.
