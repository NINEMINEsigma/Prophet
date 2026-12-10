# Prophet

Prophet 是一个可独立安装的 VS Code 编程 Agent。它使用你配置的模型，在 VS Code 内搜索、读取和修改项目，在本地保存会话和用量，并提供可选的行内代码补全。

## 安装与使用

1. 在 VS Code 桌面版 1.109 或以上版本打开扩展视图菜单，选择 **Install from VSIX…**，安装 `output/` 里的 `prophet-<版本>.vsix`。如果更新后保存设置时提示配置尚未注册，请重新加载 VS Code 窗口，再保存设置。
2. 点击活动栏的 **Prophet**，或从命令面板运行 **Prophet: Open Chat** 打开聊天。输入框底部的滑杆按钮和 **Prophet: Open Settings** 都会打开独立的设置页。左侧可切换常规、Agent、Skills、模型、调用记录和用量，每页顶部有一句说明当前页能做什么。选择 **Add a model** 或运行 **Prophet: Manage Models** 可直接打开模型页。首次使用请先在 **常规 → 外观** 确认界面语言。
3. 模型页用卡片列出全部已保存的模型，卡片上显示显示名称、模型标识、请求协议，以及「聊天」「补全」标记。点任意卡片或 **添加模型** 会在弹窗中打开表单；在 **基础** 组选择模型类型和请求协议，填写服务器地址、模型名称和 API Key。已保存的 Key 会填入输入框，点 **显示** 可以查看。弹窗右上角的关闭按钮、**取消** 或 Esc 都可以关掉表单，有未保存修改时会先确认。勾选 **使用完整请求地址** 时，请求使用所填地址。取消勾选后，所填地址作为 Base URL，发送时按协议追加路径。点击 **测试连接** 后，可从 **查看详情** 查看首字耗时、总耗时、输出 Token 和返回内容。服务未返回用量时，输出 Token 标为估算。
4. 在输入框底部选择聊天模型。按 **Enter** 发送消息，按 **Shift+Enter** 换行。选中编辑器内容后，可点击输入框的回形针图标，也可右键选择 **Prophet: Attach Selection to Chat**。当前选区会显示在输入框上方，发送前可以移除。

| 协议 | 完整端点示例 |
| --- | --- |
| OpenAI Chat Completions | `https://api.openai.com/v1/chat/completions` |
| OpenAI Responses | `https://api.openai.com/v1/responses` |
| Anthropic Messages | `https://api.anthropic.com/v1/messages` |
| 本机兼容服务（Chat Completions） | `http://127.0.0.1:11434/v1/chat/completions` |

使用 `local-cursor-server` 时，可在它的设置中开启外部 API，将显示的 `http://127.0.0.1:<端口>/byok/v1` 填作 Prophet 的 Base URL，选择协议，填写外部 API Key，再从模型列表选择服务公布的模型 ID。Agent 的文件和终端工具在 VS Code 扩展宿主执行。也可以直接使用支持工具调用的模型端点。

端点支持 HTTP 和 HTTPS，包括局域网服务。模型表单的 **高级** 组可以设置最大输出 Token、上下文窗口和推理强度，以及启用自定义 Headers 和额外参数。额外参数覆盖同名的请求默认值。例如，兼容服务需要旧式 Chat Completions 字段时，可以填 `{"max_tokens":1024}`，请求会使用该字段和原值。按 `local-cursor-server` 的规则，请求构造时会报告试图覆盖 `model`、`messages` 等由客户端生成的字段。额外参数和请求头中的 `{{SessionId}}` 会替换为当前会话 ID。

总请求超时和流空闲超时沿用 `local-cursor-server` 的默认值（分别为 60 分钟和 30 分钟）。用 `prophet.provider.requestTimeoutSeconds` 和 `prophet.provider.streamIdleTimeoutSeconds` 调整，设为 `0` 可关闭对应计时。模型管理页的 **测试连接** 沿用原项目的 45 秒测试时限，也可随时点击 **取消请求**。生成聊天回复时可点击输入框右侧的停止按钮。

## 界面与语言

Prophet 的聊天侧栏、设置页和内联审阅提供简体中文和 English 两套文案。在 **Prophet 设置 → 常规 → 外观** 选择 **界面语言**，或直接设置 `prophet.ui.language`（`auto`、`zh-cn`、`en`）。`auto` 跟随 VS Code 的显示语言。切换后设置页和已打开的内联审阅页就地更新文案，未保存的模型表单内容不会丢失；聊天侧栏会重新加载，未发送的输入内容会丢失。

聊天侧栏的引导与快捷操作：

- 空会话会显示欢迎语和提示；尚未添加模型时显示 **添加模型** 按钮。
- 在输入框里直接键入 `@`、`$` 或 `/` 会打开对应候选列表：`@` 引用工作区文件夹、目录、文件和历史会话，`$` 选择工作区技能，`/` 选择命令。工具栏的回形针按钮（或 `Ctrl+Alt+L` / `⌘⌥L`）引用当前编辑器选区。
- 标签栏右侧依次是新建会话、会话历史和会话选项；会话选项提供重命名、导出为 Markdown 和删除会话。
- 工具栏右侧的按钮依次打开 Prophet 设置、上下文用量详情、引用选区、停止回复和发送。
- 每轮对话提供编辑、撤回或回退、查看模型调用和复制；最终回复完成，或本轮回复停止、中断后，工具活动会收进「工具调用链」。展开后仍可查看每次调用的请求参数与输出，并在原始参数和预览之间切换。

内联审阅页支持 `Alt+↑` 和 `Alt+↓` 在改动块之间跳转，`Ctrl+S` 或 `⌘S` 保存当前文件。

界面文案的双语范围是聊天、设置、模型、用量和内联审阅。Agent 工具与模型服务返回的技术错误信息，以及 `package.json` 中的命令标题，仍为英文。

## VS Code 内的工作流

- **会话**。侧栏支持中断流式回复、切换历史会话、重命名、删除和导出 Markdown。续聊会保留已完成对话。失败轮次也会提供原始任务、已保存的回复片段，以及 Agent 已记录的文件修改和计划。设定模型上下文窗口后，Prophet 按原项目的 Token 估算方法和比例余量保留能放入上下文的最近轮次，并在聊天里标记本次省略的轮数。原始历史保存在本机。
- **会话事件**。同一会话下次发送消息时，Agent 会收到最近未完成轮次的状态，例如用户停止、会话中断、请求超时或服务端 HTTP 错误；若聊天模型配置发生变化，也会收到通知。停止或失败不会触发自动重试。「轨迹」中的「会话事件」显示发给模型的内容，不包含原始错误响应、端点地址或凭据。旧轮次若没有保存模型配置快照，Prophet 不会猜测是否换过模型。
- **上下文用量**。输入框底部的环形按钮显示当前模型上下文的占用比例。点击可查看估算 Token 总数，以及系统提示词、工具定义和对话的用量。模型未设置上下文窗口时，详情仍会列出估算 Token。
- **Agent**。在受信任工作区，模型可以列出文件、搜文本和符号、读取文件和诊断、创建或修改文件、更新计划和提问。终端命令需确认，运行后会把输出和退出码交回模型。多根工作区优先使用当前编辑器所在目录，模型也可以指定其他已打开的根目录。在 **Prophet 设置 → Agent** 可调整每轮模型请求上限（`prophet.agent.maxModelRequestsPerTurn`），默认 100 次，设为 0 可取消次数限制。
- **消息操作**。点铅笔编辑并重新发送。点最后一条消息上的回退箭头可撤回为草稿，对较早消息执行回退会在确认后移除该条及后续消息，并将原文放回输入框。文件修改由 VS Code 的编辑器撤销或版本控制处理。
- **流式回复**。模型端点通过 SSE 返回的文本会随生成显示。展开工具卡片可查看请求参数和输出。文件改动显示 Diff，文件读取显示行号，计划显示步骤状态。点击 **Raw** 可切换到原始参数和工具输出。端点返回完整 JSON 时，侧栏会标明返回方式。
- **审阅 Agent 修改**。`replace_text` 和 `create_file` 执行后，Prophet 自动打开可编辑的单列审阅页。红底显示被删除的原文，绿底标出当前文件中的新增行。可直接编辑当前文件并用 `Ctrl+S` 或 `⌘S` 保存，用 `Alt+↑` 和 `Alt+↓` 在改动块之间跳转。改动块、聊天侧栏每个文件的行尾和列表顶部都提供 **✓** 保留和 **×** 撤销。与手动编辑重叠的改动会标为冲突，由你决定保留或手动处理。待审阅状态按工作区保存。
- **工作区提示词**。打开、重载受信任的工作区或手动刷新时，如果缺少 `.prophet/`，Prophet 会创建它并写入系统提示词 `.prophet/system/agent.md` 和每个工具的 `.prophet/tools/<工具名>.md`。已有目录中的默认文件被删除后，Prophet 会用内置模板补回缺失文件，保留已有文件。留空的文件在请求中使用内置默认提示词。
- **工作区记忆**。初始化或刷新时，Prophet 会补建缺失的 `.prophet/.gitignore`，用 `/memory/` 忽略 `.prophet/memory/`。已有的 `.gitignore` 不会被修改，已被 Git 跟踪的文件也不会自动取消跟踪。
- **刷新提示词**。可以请 Agent 编辑提示词文件。保存 Markdown 后，在命令面板运行 **Prophet: Refresh Workspace Prompts**，新请求会使用刷新后的内容。在多根工作区中，命令刷新当前编辑器所属的根目录，找不到所属根目录时使用第一个。工具文件开头是工具说明，形如 `` ## Parameter `folder` `` 的小节用于填写参数说明，请保留参数名。
- **工作区 Skills**。在受信任的工作区，将 skill 放在 `.prophet/skills/<skill-name>/SKILL.md` 或 `.agents/skills/<skill-name>/SKILL.md`，并在 YAML 文件头填写 `name` 和 `description`。同名时优先使用 `.prophet/skills`。在聊天输入框键入 `/` 或 `$` 打开技能列表，继续输入可筛选。按 Enter、Tab 或点击候选项可插入技能标签，发送时加载完整指令。列表底部的 **Manage Skills** 会打开 **Prophet 设置 → Skills**，显示工作区、技能来源和扫描提示。多根工作区的聊天目录选择与 Agent 工具一致。
- **TAB 补全**。在模型管理页点击 **用于 TAB 补全** 选择模型。在受信任工作区的文件里，按 `Alt+\`（macOS 上为 `Option+\`）、点击右下角的 **智能 Tab**，或运行 **Prophet: Trigger Smart Tab** 可立即请求建议。打开 **自动 TAB 补全** 后，输入停顿时也会请求建议。右下角会显示等待、生成和请求结果，出现灰色行内建议后可按 `Tab` 接受。请求会发送光标附近的文本给所选模型。
- **提交信息**。在 Git 中暂存更改，再运行 **Prophet: Draft Commit Message from Staged Changes**。请求使用完整的暂存差异。如果已配置的上下文窗口放不下，Prophet 会提示。审阅后，草稿会填入源代码管理输入框。
- **用量**。在设置页打开 **用量**，或运行 **Prophet: Show Model Usage**。选择模型可切换该模型的总览和图表。展开任一模型可比较各功能的完成率和平均耗时，并查看请求、Token、缓存和耗时的精确数值。
- **调用详情**。在设置页打开 **调用记录**，运行 **Prophet: Show Model Calls** 也可跳到这里。点回复旁的 **Calls** 会筛选当前回复，选中一条记录后可查看状态、耗时、TTFB、TTFR、TTFT 和 Token 用量。一次 Agent 回复涉及多轮模型请求时，每轮都有独立记录。
- **轨迹**。整个会话共用一条时间线，由上到下从旧到新排列，无需逐轮展开。系统提示词、技能目录和子代理注册信息在首次记录或内容变化的位置列出，随后是用户消息、本轮上下文、模型请求、工具活动和回复。点击任一事件查看详情，顶部可加载更早的事件。自动记忆检查不作为用户消息出现在聊天中，而是显示在触发它的回复下方，作为系统分支。有执行轨迹的审查与主轮次共用同一套事件：按记录的位置显示模型请求、工具执行（含参数、结果和状态）以及助手输出。分支缩进表示这些事件属于自动审查；注入的请求不会被当作用户自己发送的消息。对于仅保存了消息或请求与汇总回复的旧归档，会标明记录不完整，不推测调用次数、耗时或执行顺序。若模型确认无需更新，独立检查轮次会被移除，但分支仍保留注入的请求和检查结果。旧快照只反映当时记录的内容；无法还原先后关系的旧调用会标注「顺序未知」。无状态接口会重传当前会话前缀和保留的历史；要核对某一次实际发送的请求，可开启详细记录。
- **请求和响应内容**。在 Prophet 设置的 **调用记录** 页开启 **详细记录** 后，新调用的请求头、请求体与响应流会写入本地 SQLite。开关保存在同一个数据库中。详细内容可能包含提示词和工作区内容，记录会遮盖 URL 查询值、认证和自定义请求头的值。请求与响应内容分别最多捕获 1 MiB。

### 内置与工作区 Subagent

安装 Prophet 后，打开或重载受信任且可写的工作区，扩展会从随包提供的模板自动生成 `.prophet/subagents/*.md`。不论工作区原先是否已有 `.prophet/`，都无需手工复制。多根工作区的每个根目录分别生成自己的文件。可直接在聊天中指定下列角色，例如“请调用 `CodeReviewer` 审查当前改动，不修改文件”。

| 工作阶段 | 调用名称 |
| --- | --- |
| 需求与计划 | `ProductManager`、`ProjectManager` |
| 交互与架构 | `InteractionDesigner`、`FrontendArchitect`、`BackendArchitect`、`DatabaseDesigner` |
| 实现 | `FrontendDeveloper`、`BackendDeveloper` |
| 评审与文档 | `CodeReviewer`、`Documentarian`、`Localizer` |
| 交付与运维 | `DevOps`、`SRE` |

角色模板参考 CharacterManagement 的工作流。实际委派只使用当前工作区的角色文件，不直接调用扩展内的模板。初始化和 **Prophet: Refresh Workspace Prompts** 只补缺失文件，不覆盖已有文件；如果不同文件已经有效注册同名角色，也不会生成重复角色。删除默认角色文件后，该角色不再可用，直到重载工作区或手动刷新时补回。

可直接编辑生成的文件，也可用新文件添加角色。例如，将 `.prophet/subagents/code-reviewer.md` 改为：

```markdown
---
name: CodeReviewer
description: 审查代码变更，查找行为回归和遗漏的边界条件
---

阅读与任务相关的改动，按影响排序列出发现，并给出文件位置。
```

默认以文件名（去掉 `.md`）作为调用名称，也可以在文件头用 `name` 指定；名称区分大小写，同一工作区不要重复注册。可用 `model` 指定 Prophet 已保存的模型配置 ID 或唯一显示名称；省略时继承当前聊天模型。每次委派都会重新读取当前工作区文件，修改角色后无需刷新提示词。格式不正确的文件会报告注册错误，不会被默认模板静默替换。

在 **Prophet 设置 → Agent → 子代理** 中，可为每个工作区根目录下的角色选择已保存的模型，或明确设为**跟随会话模型**。该选择覆盖 Markdown 中的 `model`，不改写文件；切回默认选项会重新采用文件设置。角色模型配置被删除后，请在此处重新选择。

主 Agent 通过 `run_subagent` 传入任务和所需上下文。子 Agent 使用独立的消息历史，可以调用工作区工具，沿用当前聊天的终端审批、取消信号与单轮模型请求额度。任务完成后，工具结果显示角色、实际使用的模型配置和回复，由主 Agent 继续处理。

每次委派时，主 Agent 可以用 `mode` 选择执行方式。默认的 `blocking` 会等待子 Agent 返回再继续。`background` 会立即返回任务 ID，主 Agent 可以同时处理独立工作，再用 `wait_subagent` 和该 ID 取得结果。若主 Agent 准备结束本轮时还有未领取的任务，Prophet 会等待这些任务并将结果交给主 Agent 汇总。**子代理最大并发数**默认是 4，由同一 VS Code 窗口的所有会话共享，限额同时适用于同步与后台子代理。超出的任务按提交顺序排队，设为 0 则不限。点击 **Stop response** 会取消本轮的主 Agent，以及本轮正在运行或排队的子代理。

## 持久化与迁移

扩展使用 VS Code 的本地扩展存储目录保存 `prophet.sqlite`。运行 **Prophet: Reveal Data Folder** 可以打开该目录。可通过用户设置 `prophet.dataDirectory` 指定绝对路径，重新加载窗口后生效。模型配置和用量以数据库为范围，会话历史按工作区区分。更改存储目录前，可以运行 **Prophet: Back Up Local Data**，将数据库备份到一个新文件。恢复时关闭使用该目录的所有 VS Code 窗口，在目标目录放置名为 `prophet.sqlite` 的备份副本，再打开窗口。恢复后进入原工作区，使用 **History** 查找会话。

API Key 和自定义请求头存放在 VS Code SecretStorage。SQLite 备份和 **导出 Prophet 配置** 生成的 JSON 会保留完整模型端点和查询参数。换电脑或 VS Code 用户数据目录时，请在模型管理页重新填写凭据。对话、选区和工具结果以明文保存在本机 SQLite 中。Agent 会把选区和完成任务所需的工具结果发送给配置的模型服务。

从原项目迁移时，先准备 `cursor-byok.db` 的一致备份，在模型管理页展开 **导入与导出**，选择 **从 local-cursor-server 导入模型和 API Key**。导入会保留源配置的 `base_url` 和 `use_full_url`，并把 API Key 和自定义请求头存入 VS Code SecretStorage。导入结束后可以在状态栏查看保存或更新的密钥数。重复导入会更新可唯一匹配的记录并保留选择状态，也可以把旧版保存为完整请求路径的记录恢复成 Base URL。**导入 Prophet 配置** 用于导入 Prophet 导出的无凭据 JSON。历史、证书、代理和插件继续保存在原项目的数据目录。

## 开发与打包

需要 Node.js 22.16+ 和 npm。使用 VS Code 打开项目，按 F5 启动扩展开发宿主。

```sh
npm ci
npm test
npm run package
```

每次成功打包都会推进小版本，并生成 `output/prophet-<版本>.vsix`。需要手动指定大版本、中版本或修饰符时，使用 `npm run package -- --major 1`、`npm run package -- --minor 2` 或 `npm run package -- --modifier beta.1`。用 `npm run package -- --stable` 去掉当前修饰符。

```text
src/
├── extension.ts       # 扩展入口、命令及服务生命周期
├── chat.ts            # 会话、编辑器选区与聊天侧栏消息
├── context.ts         # 按模型上下文窗口计算输入预算
├── agent/
│   ├── prompt.ts      # 模式提示词与当前 IDE 上下文
│   ├── run.ts         # 模型调用、工具执行和续跑循环
│   ├── tools.ts       # VS Code 工作区工具
│   └── terminal.ts    # 命令确认和终端执行
├── models.ts          # 模型、端点与凭据的校验
├── model-manager.ts   # 配置、模型测试、导入导出与 SecretStorage
├── model-panel.ts     # 模型管理编辑器及表单消息
├── import-cursor.ts   # 只读导入 local-cursor-server 的模型配置
├── model-import.ts    # 模型导出格式与重导入匹配
├── provider.ts        # 三种协议的请求、流式响应与用量
├── provider-tools.ts  # 工具定义、调用与结果的协议转换
├── store.ts           # SQLite 会话、配置、用量及备份
├── review.ts          # 编辑器差异、审阅操作及工作区存储
├── review-state.ts    # 待审阅改动的范围和冲突计算
└── editor.ts          # 行内补全与 Git 提交草稿
media/                # 模型管理编辑器、聊天侧栏及活动栏图标
resources/subagents/  # 随扩展打包的子代理模板
test/                 # 协议、SQLite 持久化与模型导入测试
```

请求从 VS Code 扩展宿主发往配置的端点，流式文本和工具进度回到侧栏。Agent 将 VS Code 工具执行结果交回模型，继续生成，SQLite 在执行过程中保存会话检查点。项目参考 `local-cursor-server` 的分模式提示词、工具清单和模型执行循环，使用 VS Code 扩展 API 实现客户端工具。

MIT 许可。保留 `local-cursor-server` 和上游 [cursor-byok](https://github.com/leookun/cursor-byok) 的版权声明，见 `LICENSE`。

### 聊天斜杠指令

在聊天输入框开头输入 `/` 可筛选指令。用方向键选中，按 Tab 或 Enter 补全，填写参数后按 Enter 发送。

| 指令 | 行为 |
| --- | --- |
| `/summarize` | 使用当前模型和工作区摘要提示词总结已有对话，结果保存在当前会话。 |
| `/new` | 在聊天面板中打开新会话标签。 |
| `/history` | 打开当前工作区的会话历史。 |
| `/settings` | 打开 Prophet 设置。 |

在受信任的工作区创建 `.prophet/commands/review.md` 即可定义 `/review`。文件名可用字母、数字或连字符。Markdown 正文作为用户提示词，`$ARGUMENTS` 会替换为指令后的文本；省略占位符时，参数会追加到正文末尾。例如：

```markdown
审查 $ARGUMENTS 的修改，按严重程度列出问题，并给出对应文件和行号。
```

保存后输入 `/review src/chat.ts` 即可调用。内置指令名保留。同名的工作区技能仍可通过 `$技能名` 调用。
