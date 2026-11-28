# DSH 安装

从 [README](README.md) 准备私有配置和 `bindings.dsh`。`ABSOLUTE_DSH_HOME_DIRECTORY` 指含 `sessions` 和 `profiles` 的 DSH 数据目录。确认 `ABSOLUTE_DSH_DESKTOP_PROFILE_DIRECTORY` 是当前客户端的已初始化 profile，通常是该数据目录下的 `profiles/desktop`。该目录应包含 `package.json` 和 `pnpm-lock.yaml`。

`ABSOLUTE_DSH_SDK_ENTRY_FILE` 填 DSH 安装中的会话持久化模块入口。Windows 桌面版通常在应用安装目录的 `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-persistence/lib/index.js`，应使用安装版本中的实际路径。它在 DSH 自己的运行时中用于定位宿主的 `@deepseek-ai/dsh-llm`。

从源码根目录生成本地包。设 `ABSOLUTE_DSH_PACKAGE_DIRECTORY` 为私有目录下尚未创建的子目录。生成后完全退出 DSH，再执行安装。包从生成目录链接到所选 profile，之后保留该目录。

```text
node build-dsh.mjs "ABSOLUTE_SETTINGS_FILE" "ABSOLUTE_DSH_PACKAGE_DIRECTORY"
node "ABSOLUTE_DSH_PACKAGE_DIRECTORY/install-dsh.mjs" "ABSOLUTE_DSH_DESKTOP_PROFILE_DIRECTORY"
```

设置好所需开关，重开 DSH 并进入选定会话。设置文件同级的 `dsh-status.jsonl` 记录 `loaded`、选定会话状态及功能回执。插件在宿主内定时运行，按已绑定的会话判断是否需要整理或续做。修改绑定或启用原本关闭的功能后重开 DSH。

## 可选的断网续做

把 `inspect-binding.mjs` 返回的 `networkRecovery.dshAfter` 复制进设置。将会话实际选择的提供方 ID 和该提供方的无凭据 HEAD 探测地址填进 `dshProbeUrls`，再启用 `networkRecovery.dsh`。只有启用后的终止传输故障会候选续做，已经提交的续做按原生回执去重。

## 连接有原文同步的会话

如果另一插件会同步该会话的原档，先确认它能过滤整理材料、清单和重要提示词。支持整理回执的本地桥接可在 `dsh.bridge` 中指定 `port` 及 `directory`。端口是已配置的回环 HTTP 服务端口。目录用 `ABSOLUTE_BRIDGE_RECEIPT_DIRECTORY` 替换，为双方配置的同一个本地收据目录。保护会校验桥接健康回执，连接无效时保留普通会话。绑定没有这种过滤的原文同步会话时，可以把整理留在未参与原文同步的会话中。

## 卸载

完全退出 DSH，再使用同一个生成包执行下方命令。安装器会在生成包的私有运行目录备份 profile 清单与锁文件。

```text
node "ABSOLUTE_DSH_PACKAGE_DIRECTORY/install-dsh.mjs" "ABSOLUTE_DSH_DESKTOP_PROFILE_DIRECTORY" --remove
```
