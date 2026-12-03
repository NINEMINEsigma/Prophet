# Repository Guidelines

## Project Structure

Prophet is a standalone desktop VS Code extension inspired by Cursor. It provides model-backed chat, workspace tools, and inline completions. `src/extension.ts` registers commands and wires up the extension. `src/agent/` handles prompts, the model and tool loop, and terminal confirmation. `src/provider.ts` and `src/provider-tools.ts` handle model protocols. `src/store.ts` manages SQLite persistence, and `src/model-manager.ts` manages model settings and credentials.

`media/` contains the chat and model-management webview assets and the extension icon. `test/` contains CommonJS tests that load compiled modules from `dist/`. Treat `dist/` and VSIX files as generated output.

## Build, Test, and Development

Use Node.js 22.16+ with npm and desktop VS Code 1.109+.

- `npm ci` installs dependencies from the lockfile.
- `npm run build` compiles TypeScript into `dist/`. `npm run watch` recompiles on changes.
- Press **F5** and select **Run Prophet** to build and launch the Extension Development Host.
- `npm test` builds the extension and runs the test suite.
- `npm run package` advances the patch version and builds a new `.vsix` in `output/`. Change the major or minor version only when the user explicitly requests it.

## Coding Style

Match the surrounding code. Use two-space indentation, double quotes, and semicolons in TypeScript and JavaScript. Use kebab-case for multiword filenames, `camelCase` for functions and variables, and `PascalCase` for types and classes. `npm run build` enforces strict TypeScript checking.

## Testing

Use `node:test` with `node:assert/strict`. Name suites after the module or feature, such as `test/model-panel.test.cjs`, and describe the expected behavior in each test name. Use loopback HTTP fixtures for provider tests and temporary SQLite databases for persistence tests. A human reviewer can run a focused suite with `node --test test/provider.test.cjs` after building. CI runs tests and packages the extension on Windows, macOS, and Linux. No coverage threshold is configured.

## Manual Acceptance

When an extension change requires human acceptance, use the `package-prophet` skill to produce a fresh VSIX before handing off. Include a link to the generated VSIX and the suggested acceptance steps in the handoff.

All verification and acceptance must be performed by a human reviewer. Agents may run the build invoked by the packaging command. Agents must not run standalone builds, tests, lint checks, smoke tests, or any other verification, or trigger them through CI.

## Commits and Pull Requests

Use concise, one-line imperative commit subjects, following Prophet’s commit-drafting prompt. In pull requests, summarize the change, link related issues when available, and list steps for human acceptance. Include screenshots from the reviewer for visible webview changes. Keep API keys, custom request headers, and local databases out of commits and screenshots.
