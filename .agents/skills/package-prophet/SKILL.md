---
name: package-prophet
description: 打包 Prophet 桌面 VS Code 扩展，生成用于安装或重装的 VSIX。适用于 Prophet 仓库中的打包、重新打包和生成安装包请求。
---

# 打包 Prophet

1. 在此技能所属的 Prophet 仓库根目录运行 `npm run package`。仓库根目录包含 `name` 为 `prophet` 的 `package.json` 和 `.agents/`。
2. 打包脚本会自动推进小版本，并在成功后保留 `package.json` 和 `package-lock.json` 的新版本号。仅在用户明确指定大版本或中版本时传入 `-- --major N` 或 `-- --minor N`。仅在用户要求时，用 `-- --modifier beta.1` 设置修饰符，或用 `-- --stable` 清除当前修饰符。
3. 如果打包因为依赖缺失而失败，运行 `npm ci`，然后重试同一个打包命令。仓库脚本会创建 `output/`，并通过 VSCE 的预发布脚本编译扩展。
4. 等待打包命令结束。成功时提供新版本号和日志中 `output/prophet-<版本>.vsix` 的绝对路径，并说明可在 VS Code 中使用 **Extensions: Install from VSIX…**。失败时说明具体错误。

单纯打包时沿用仓库对人工验收的约定，省略额外的构建、测试、安装和发布步骤。
