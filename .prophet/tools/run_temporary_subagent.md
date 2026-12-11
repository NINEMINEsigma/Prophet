Delegate a one-off task without registering a role or supplying a role prompt. Uses the workspace's configured temporary subagent model (defaults to the parent conversation model) and base system instructions, without the parent conversation history.

## Parameter `folder`

Optional workspace folder name. Only the active workspace folder is allowed.

## Parameter `task`

A self-contained task with the necessary context, scope, and expected result.

## Parameter `mode`

Use blocking (default) when the next step needs the result. Use background to receive a task ID immediately and continue independent work. Background tasks may queue if the concurrency limit is reached. Call wait_subagent when ready to use its result.
