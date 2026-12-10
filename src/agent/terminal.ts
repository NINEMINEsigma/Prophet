import { stripVTControlCharacters } from "node:util";
import * as vscode from "vscode";
import type { ToolExecution } from "./run";

export async function runTerminal(folder: vscode.WorkspaceFolder, command: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const terminal = vscode.window.createTerminal({
    name: "Prophet", cwd: folder.uri,
    env: { GIT_PAGER: "cat", PAGER: "cat" },
  });
  const subscriptions: vscode.Disposable[] = [];
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    terminal.show(true);
    return await new Promise<ToolExecution>((resolve, reject) => {
      const chunks: string[] = [];
      const failure = (text: string) => ({
        text, output: chunks.length ? `${text}\n${stripVTControlCharacters(chunks.join(""))}` : text, error: true as const,
      });
      const fail = (text: string) => resolve(failure(text));
      abort = () => resolve({ ...failure("Terminal command cancelled."), interrupted: true });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      timer = setTimeout(() => fail("The terminal did not initialize shell integration. Enable VS Code shell integration for this shell."), 10_000);
      subscriptions.push(vscode.window.onDidCloseTerminal(closed => {
        if (closed === terminal) fail("The Prophet terminal closed before returning a result.");
      }));
      const start = (shell: vscode.TerminalShellIntegration) => {
        clearTimeout(timer);
        timer = setTimeout(() => fail("The terminal command exceeded its 120 second timeout."), 120_000);
        try {
          const execution = shell.executeCommand(command);
          const reading = (async () => {
            for await (const text of execution.read()) chunks.push(text);
          })();
          const readFailed = (error: unknown) => fail(error instanceof Error ? error.message : "Could not read the terminal output.");
          void reading.catch(readFailed);
          subscriptions.push(vscode.window.onDidEndTerminalShellExecution(event => {
            if (event.execution !== execution) return;
            void reading.then(() => {
              const raw = chunks.join("");
              const header = `Exit code: ${event.exitCode ?? "unknown"}\n`;
              const output = header + stripVTControlCharacters(raw);
              const text = raw.length > 12_000
                ? `${header}${stripVTControlCharacters(raw.slice(0, 12_000))}\n[Output truncated.]` : output;
              resolve({ text, output, error: event.exitCode === 0 ? undefined : true });
            }).catch(readFailed);
          }));
        } catch (error) { reject(error); }
      };
      if (terminal.shellIntegration) start(terminal.shellIntegration);
      else {
        const ready = vscode.window.onDidChangeTerminalShellIntegration(event => {
          if (event.terminal !== terminal) return;
          ready.dispose();
          start(event.shellIntegration);
        });
        subscriptions.push(ready);
      }
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    for (const subscription of subscriptions) subscription.dispose();
    terminal.dispose();
  }
}
