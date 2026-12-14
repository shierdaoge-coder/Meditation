# Codex 安装

从 [README](README.md) 准备私有配置和 `bindings.codex`。`ABSOLUTE_CODEX_HOME_DIRECTORY` 是该 Codex 客户端登录并保留会话的目录，默认是用户目录下的 `.codex`。使用隔离整理工作会话或断网续做时，`ABSOLUTE_CODEX_EXECUTABLE` 填实际 Codex CLI 路径。隔离整理使用的 `CODEX_MODEL_ID` 填该账户有权使用的模型 ID。绑定的 `cwd` 使用会话的工作目录，即 `ABSOLUTE_CODEX_WORKSPACE_DIRECTORY`。

## 选择整理模式

- `codex.reviewMode` 为 `worker` 时，定时任务按条件启动隔离整理回合，模型和档位取自配置。旧配置沿用此模式。
- `codex.reviewMode` 为 `next-turn` 时，定时任务登记已完成的会话增量。已审阅的 Hook 在该会话下一次自然输入时载入最新版重要记忆与检查单。复核由当前回合的模型完成，提交经验证后写入并推进游标。要启用此模式，配置顶层与 `codex.enabled` 均设为 `true`，按下方步骤安装和审阅两个 Hook。仅做前台复核时，整理工作会话的模型、档位与可执行文件可省略。

## 后台检查

设置好想启用的功能后，从源码根目录运行只读检查。

```text
node codex-daily.mjs --check "ABSOLUTE_SETTINGS_FILE"
```

选择 `worker` 时，可单独执行下方命令检查 CLI、账户和隔离配置。检查期间不发送模型提示。

```text
node codex-daily.mjs --check-worker "ABSOLUTE_SETTINGS_FILE"
```

后台每次执行 `node codex-daily.mjs --tick "ABSOLUTE_SETTINGS_FILE"` 检查一次。可用每五分钟运行一次的当前用户定时任务。触发后按所选整理模式启动工作会话或登记待复核批次。

在 Windows 的任务计划程序中，将操作的程序设为 `ABSOLUTE_PYTHONW_EXECUTABLE`，即 Python 3 的 `pythonw.exe`。添加以下参数，避免周期检查产生可见控制台。将 `ABSOLUTE_MEDITATION_SOURCE_DIRECTORY` 换成含 README 的源码根目录，`ABSOLUTE_NODE_EXECUTABLE` 换成该机器的 Node 24 程序。配置为当前用户登录时运行，任务已运行时保留现有实例。

```text
-B "ABSOLUTE_MEDITATION_SOURCE_DIRECTORY/codex-daily-hidden.py" "ABSOLUTE_NODE_EXECUTABLE" "ABSOLUTE_SETTINGS_FILE"
```

## 前台复核与提示词重读

将输出目录选在私有位置。它是尚未创建的市场根目录，`ABSOLUTE_CODEX_MARKETPLACE_DIRECTORY` 在生成与安装两处复用。构建器记录 Node、源码及设置文件的实际路径。

```text
node important-prompt-codex-entry.mjs "ABSOLUTE_CODEX_MARKETPLACE_DIRECTORY" "ABSOLUTE_NODE_EXECUTABLE" "ABSOLUTE_SETTINGS_FILE"
codex plugin marketplace add "ABSOLUTE_CODEX_MARKETPLACE_DIRECTORY"
codex plugin add meditation-important-prompt@meditation-local
```

如果 `codex` 未加入 PATH，在 PowerShell 使用 `& 'ABSOLUTE_CODEX_EXECUTABLE'` 调用，后面逐个追加命令参数。随后在客户端按常规流程审阅此插件的 `UserPromptSubmit` 与 `Stop`。前台复核可先运行一次 `--tick`。出现 `review-pending` 后，在绑定会话正常发言一次，核对检查单是否载入以及整理回执或游标是否推进。需要单独重读重要提示词时，再启用 `importantPrompt.enabled`。移动源码、Node 或配置文件后，重新生成入口并正常审阅变更。

## 可选的断网续做

把 `inspect-binding.mjs` 返回的 `networkRecovery.codexAfter` 复制进设置，再打开 `networkRecovery.codex`。它使用归档字节位置，只跟踪启用后的原会话输入。在 `codexProbeUrls` 中以宿主实际的 `modelProvider` 为键，配置该提供方接受无凭据 HEAD 探测的 URL。

Codex 后台需要与桌面共享同一原生宿主。已经有授权的共享 App Server 时，可将 `codexConnectionFile` 指向仅当前用户可访问的 JSON 文件。它包含回环 WebSocket 的 `url` 和该宿主的能力票据 `token`。桌面应已从同一宿主打开绑定会话。

Windows 桌面支持通过下方静默方式启动共享宿主。此模式使用客户端已有的本机 WebSocket 入口，要求系统已登记 `chatgpt-desktop.exe`，CLI 支持 `app-server` 的能力票据与原生会话队列。保留 `codexConnectionFile` 缺省值。把 `ABSOLUTE_PYTHONW_EXECUTABLE` 设为 Windows 快捷方式的程序，在其后附上这些参数。

```text
-B "ABSOLUTE_MEDITATION_SOURCE_DIRECTORY/codex-daily-hidden.py" "ABSOLUTE_NODE_EXECUTABLE" "ABSOLUTE_SETTINGS_FILE" --shared-desktop
```

完全退出 Codex 后打开此快捷方式。检查配置旁的 `codex-shared-desktop-status.jsonl`，`host-ready` 表示主会话已接入。普通启动可继续使用。使用普通启动时，后台会等待共享宿主。需要停用全部功能时，关闭各自开关，移除定时任务，并通过 Codex 卸载本地提示词插件。
