# meditation

meditation 为选定的 Codex 或 DeepSeek Harness（DSH）会话自动整理本地记忆。它把新增对话和待维护文档一次交给模型，模型返回 Markdown 修改清单，程序校验后写入。游标在整批写入成功后推进。日记追加保留，模型可以更新长期记忆、行为原则和相关 skill。

两个宿主可以独立使用。记忆整理、重要提示词重读以及断网续做各有开关，配置样例默认关闭。整理按空闲时间或上下文用量触发，每个绑定会话每日最多发起一次整理请求。高用量可跳过空闲倒计时，容量仍须满足预留要求。

| 功能 | Codex | DSH |
| --- | --- | --- |
| 整理 | 可由隔离工作会话生成清单，也可在主会话下一次自然对话中复核 | 插件在已打开的绑定会话内检查，沿用该会话的模型 |
| 重读 | 后台登记，下一次自然输入由已信任的 Hook 读入 | 插件登记，下一次自然输入读入 |
| 断网续做 | 需要桌面和后台连接同一个本机 App Server | 由绑定会话的原生队列接续 |

## 准备

需要 Node 24，含 SQLite 和 Zstandard 支持。Windows 静默后台入口另需 Python 3 的 `pythonw.exe`。Codex 的 Optional Hooks 和原生 App Server 由目标宿主提供。DSH 安装包声明兼容 `0.2.2-rc.3`。

1. 在发布源码目录之外准备一个仅当前账户能访问的目录。把 [记忆样例](examples/memory) 复制到其中的记忆目录，包含 `anchor-backups`、`importantMemory.md`、`trait.md`、`memoryCheck-list.md` 和 `skill-memory.md`。也可指向符合此结构的现有记忆目录。
2. 选择单个宿主会话，等它完成当前回合，再找到该会话的原生归档。Codex 归档在其 Home 的 `sessions` 下面，形式为 `rollout-…jsonl`。DSH 归档在其数据目录的 `sessions` 下面，形式为 `session.v4.jsonl.zstd`。
3. 从项目根目录运行下方相应命令。把返回的 `binding` 放入设置文件的 `bindings.codex` 或 `bindings.dsh`。它给出的游标从已有记录结束位置接续。检查只输出绑定和位置，输出应留在本机。

```text
node inspect-binding.mjs codex "ABSOLUTE_CODEX_ARCHIVE_FILE"
node inspect-binding.mjs dsh "ABSOLUTE_DSH_ARCHIVE_FILE"
```

安装前，复制相应的 [Codex 样例](examples/codex.settings.example.json) 或 [DSH 样例](examples/dsh.settings.example.json) 为私有设置文件。命令从含本 README 的源码根目录执行。所有 `ABSOLUTE_...` 都要换成目标机器上的绝对路径。后缀 `_FILE` 指文件，`_DIRECTORY` 指目录，`_EXECUTABLE` 指程序。Windows 的 JSON 路径用正斜线 `/` 或双反斜线 `\\`，保留引号。

- `ABSOLUTE_MEMORY_DIRECTORY` 是第 1 步准备的记忆目录。重要记忆可按主题记录简短结论和查找入口。锚点提供次级摘要，删除日志记录移除理由及去向。可自行建立 `glossary/` 存放独立词条，按需查阅。
- Codex 的 `codex.reviewMode` 默认为 `worker`。选择 `next-turn` 时，在已绑定会话的自然回合载入最新版重要记忆和检查单。[安装与选择模式](CODEX-SETUP.md)
- `ABSOLUTE_SETTINGS_FILE` 是实际使用的私有 JSON 文件。状态、整理前备份和数据库写在它的同级目录。两端可使用各自的设置文件与状态目录，并指向同一个记忆目录。
- `ABSOLUTE_IMPORTANT_PROMPT_FILE` 是使用者选择的本地 UTF-8 文件。需要该功能时，在 `importantPrompt.files` 填入真实路径，再打开 `importantPrompt.enabled`。程序只读该文件。读取的全文进入所绑定会话的模型上下文。
- `policy.maxMaterialBytes` 限制一批对话及记忆材料的总字节数。材料加上任务说明会送往所选宿主的模型服务。可在设置中加 `timeZone` 指定记忆日期，例如 `UTC`。省略时采用运行机器时区。

## 接入

[Codex 安装](CODEX-SETUP.md) · [DSH 安装](DSH-SETUP.md) · [智能体安装手册](AGENT-INSTALL.md)

需要整理时，将设置文件顶层 `enabled` 改为 `true`，并保持所选宿主的 `enabled` 开启。临时停用整理时，把顶层开关设为 `false`。重读与续做各自用对应开关管理。更换绑定或启用新功能后，重新加载相应宿主。

公开分发使用本目录的源码。由构建器生成的本地安装目录包含本机路径。实际设置、会话原档、日记、日志、数据库和备份留在本机。
