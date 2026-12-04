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

## UI Styling

Never ship browser-default or operating-system-native styling in Prophet-owned UI. Give every control an explicit appearance using the surrounding Prophet components and VS Code theme tokens. Keep semantic HTML and keyboard behavior, and style disclosure markers, hover, focus-visible, expanded, selected, and disabled states wherever applicable. Support light, dark, and high-contrast themes.

## Model Tool Prompts

When adding or changing a model-callable tool, update its implementation, schema, and editable workspace prompt in the same change. This also applies to tools enabled only in certain contexts, such as `read_conversation`.

- Register the tool with the template generation and loading paths in `src/agent/workspace-prompts.ts`. A trusted workspace must generate or restore `.prophet/tools/<exact_tool_name>.md` even when the tool is currently inactive. Preserve existing user edits.
- Keep the template's tool description and parameter headings aligned with the runtime schema. Build the model request from the loaded definition so edits take effect after **Prophet: Refresh Workspace Prompts**. When applying per-request constraints such as allowed conversation IDs, preserve the loaded descriptions.
- In the human acceptance steps for a tool change, include checking that an existing workspace gains the missing file and that an edited description appears in the model request after refresh.

## Testing

Use `node:test` with `node:assert/strict`. Name suites after the module or feature, such as `test/model-panel.test.cjs`, and describe the expected behavior in each test name. Use loopback HTTP fixtures for provider tests and temporary SQLite databases for persistence tests. A human reviewer can run a focused suite with `node --test test/provider.test.cjs` after building. CI runs tests and packages the extension on Windows, macOS, and Linux. No coverage threshold is configured.

## Manual Acceptance

When an extension change requires human acceptance, use the `package-prophet` skill to produce a fresh VSIX before handing off. Include a link to the generated VSIX and the suggested acceptance steps in the handoff.

All verification and acceptance must be performed by a human reviewer. Agents may run the build invoked by the packaging command. Agents must not run standalone builds, tests, lint checks, smoke tests, or any other verification, or trigger them through CI.

## Commits and Pull Requests

Use concise, one-line imperative commit subjects, following Prophet’s commit-drafting prompt. In pull requests, summarize the change, link related issues when available, and list steps for human acceptance. Include screenshots from the reviewer for visible webview changes. Keep API keys, custom request headers, and local databases out of commits and screenshots.
