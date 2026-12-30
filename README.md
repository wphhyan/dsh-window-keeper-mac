# dsh-window-keeper-mac

**简体中文** | [English](README.en.md)

让 macOS 上的 DSH 桌面版记住主窗口尺寸：下次启动恢复上次关闭时的几何；DSH 升级覆盖应用包后，在设置里点一个开关就能重新启用支持补丁。

[![npm](https://img.shields.io/npm/v/dsh-window-keeper-mac)](https://www.npmjs.com/package/dsh-window-keeper-mac)
![platform](https://img.shields.io/badge/platform-macOS-000000)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.1%20~%200.4.x-4B6BFB)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

## 为什么需要补丁

DSH 桌面壳创建主窗口时把几何写死、也从不记录，所以每次启动都回到 1280×820。Electron 只允许**主进程**创建和调整窗口，而 DSH 插件运行在 desktop host 子进程里，摸不到 `BrowserWindow`。macOS 上外部进程想改别的应用窗口，需要「辅助功能」授权，插件既无法可靠申请、用户多数也没开过。

所以这个插件做目前唯一无需系统授权的事：在应用壳的 `lib/main.js` 里维护一小段与版本无关的补丁——关闭/退出时记录几何，创建窗口前套用——并负责补丁之外的一切：发现 DSH 升级把它覆盖了、一键重打、校验、保留官方备份、支持一键还原。

## 功能

- **恢复**：每次启动在创建窗口之前应用上次的普通窗口尺寸与最大化标记，不会先弹小窗再跳；移动/缩放/最大化去抖保存，关窗与退出立即落盘；全屏状态不覆盖正常尺寸，且校验标题栏位于可见工作区内。
- **检测**：DSH 升级替换 `app.asar` 后，设置里的状态行会说明补丁已不在（以及上次是哪个版本）。
- **重打**：在 **设置 → 窗口记忆** 打开 `reapplyNow`（或点击「重新启用」按钮），插件从当前 `lib/main.js` 重建补丁（在独立 Worker Thread 中异步执行、不阻塞桌面端主事件循环）、校验、安装，并提示需要重启；也支持直接勾选「升级覆盖后自动重打补丁」（`autoReapply`，存在同版本官方备份时也会自动平滑升级旧补丁）。`BrowserWindow` 的 `width` 与 `height` 按顶层属性各自独立匹配，不受属性顺序影响。
- **多屏独立记忆**：按当前连接的显示器拓扑（分辨率与坐标布局）分别保存和恢复窗口尺寸，最多保留 8 套布局并在设置页直接展示各套布局明细，最小记录尺寸 `520×600`；大屏拔线切到尚未记录过的小屏时自动按目标屏 `workArea` 夹紧窗口尺寸，完全兼容旧版单屏存档。
- **平滑补丁升级**：自动识别已安装补丁版本（如 v1/v2/v3/v4 → v5），有新版补丁时主按钮自动显示「更新补丁」，直接从官方备份一步原子升级，无需手动还原再重打。
- **设置页增强**：语义状态徽章（绿/黄/红）、结构化明细键值行（含「保存时间」与转为本地时间的「最近恢复」）、DSH 0.3 设置侧栏专属图标、触发宿主重检磁盘的「刷新」（`refreshNow`）、一键「清除记忆尺寸」（`resetGeometryNow`）与「复制诊断」（附带插件版本号并自动将 `/Users/<用户名>` 脱敏为 `~`，写入失败时展示错误提示），支持简体中文与英文自动切换。
- **校验**：用 **Electron 自己的 asar 读取器**（不是本插件自己的解析器）复核临时归档；rename 之后再比对整包 SHA-256，写后不一致时尝试从备份自动回滚。
- **还原**：`revertNow`（或「还原官方包」按钮），或工具 `window_keeper` 的 `action: "revert"`，把本插件保存的官方 `app.asar` 放回；备份与当前版本不匹配时拒绝还原。

## 安装

从市场条目安装，或：

```sh
# npm 包（推荐）
dsh plugin --profile desktop add dsh-window-keeper-mac

# 或直接从 GitHub 仓库
dsh plugin --profile desktop add github:wphhyan/dsh-window-keeper-mac
```

桌面版也可以在 **插件 → 添加插件** 里选择本地目录。从旧版本升级到 `1.3.0` 后，如原为补丁 v4 或更早版本，请前往 **设置 → 窗口记忆** 点击 **「更新补丁」** 平滑升级至 v5，再按 `⌘Q` 重启生效。已验证兼容 DSH `0.4.0-rc.2`。

## 设置

**设置 → 窗口记忆**（0.3 起；同时也出现在侧边栏 **插件 → 已安装 → 窗口记忆** 的插件详情页；0.2 为「设置 → 插件 → 窗口记忆」）：

| 字段 | 含义 |
| --- | --- |
| `reapplyNow` | 重新启用开关。打开后立即打补丁，结束（成功或失败）自动复位，结果写入 `status`。 |
| `revertNow` | 还原开关。打开后立即还原官方 `app.asar`，结束后自动复位。 |
| `resetGeometryNow` | 清除记忆尺寸开关。打开后立即清除 `window-state.json` 并写入 `.reset` 标记（无存档时同样写入标记，不触碰 `app.asar`），防止正常退出时把当前尺寸写回，下次启动恢复默认尺寸（需补丁 v3+）。 |
| `refreshNow` | 刷新开关。打开后触发宿主重新检测应用包与存档状态，完成后自动复位。 |
| `autoReapply` | 默认关。可在设置页直接勾选；打开后，启动时若发现补丁缺失或有新版补丁（且官方备份匹配）会自动安装/平滑升级（仍需重启生效）。 |
| `status` / `details` / `statusData` | 只读：最近一次结果、存档尺寸、最近一次恢复与可回滚备份；`statusData` 为供设置页按语言渲染的结构化 JSON。 |
| `appPath` | 应用包路径；留空则从运行中的可执行文件自动定位。 |

工具 `window_keeper` 向 agent 提供同样的操作：`status`、`apply`、`revert`、`reset_geometry`。

## 安全性与它改了什么

- 在应用包内只修改 `Contents/Resources/app.asar`（并保留同级备份与临时暂存文件），且只在你打开开关或 `autoReapply` 开启且补丁缺失时才写。运行期另在用户数据目录写入 `window-state.json`、`window-state.json.reset`（清除记忆标记）、`window-state.log`，在插件数据目录写入 `state.json` 与 `debug.log`。
- **只允许操作当前运行的这个应用包**：`appPath` 指向别的 Electron 应用时会被拒绝，不会去改别人的安装。
- **磁盘空间与备份管理**：首次安装前先检查可用磁盘空间（macOS APFS copy-on-write 模式下仅需 64 MB，非 APFS 或回退流式拷贝时需 `2 × 归档大小 + 64 MB`），再经临时文件 + `fsync` + rename 原子保存 `app.asar.window-keeper.bak`；新版本备份落盘成功后自动清理过期的 `.bak.v*` 副本，别的版本的备份绝不会被用来覆盖新版本。
- 写入走同目录临时归档 → 校验 → 原子 rename；在 macOS APFS 卷上利用 copy-on-write 克隆仅重写 6 MB header 与 1 MB `lib/main.js`（并支持自动回退流式拷贝）；中途崩溃最多留下一个临时文件，失败时清理临时归档，写后异常自动尝试从备份回滚。
- 安装时校验：`node --check` 语法、注入区恰好 1 处、除 `lib/main.js` 外所有条目逐字节一致、Electron 读取器能打开临时归档、rename 后 SHA-256 与暂存文件一致。
- 随时回滚：

  ```sh
  cp "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.window-keeper.bak" \
     "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"
  ```

## 限制

- **仅 macOS**。其他平台报告 `not-found`，不做任何写入。
- 修改 `app.asar` 会让应用签名失效。macOS 上应用仍可启动，但可能出现签名告警；DSH 自己的更新器也可能拒绝更新或重新签名——那次更新同样会覆盖补丁，这正是「重新启用」开关存在的理由。本插件不调用 `codesign`。
- 需要对 `/Applications/DeepSeek Harness.app` 的写权限。属于当前用户的安装可以直接写；root 所有的安装需要管理员操作，本插件不做。
- 若将来的 DSH 版本开启 Electron 内嵌 asar 完整性校验，打过补丁的应用将无法启动。升级后先看状态再点开关：插件会拒绝安装 Electron 读不了的归档，但无法改变壳自身的完整性策略。
- 卸载插件不会移除补丁。先还原，再卸载。
- 只记录 primary 窗口；欢迎窗、更新弹窗、内嵌平台视图不记录。
- 崩溃或强杀最多丢失最后 400 ms 的窗口调整。

## 为什么不像 Windows 插件那样用辅助进程

Windows 上的同类插件用一个小辅助进程监视并调整窗口；macOS 不允许这样做（需要辅助功能授权）。主进程补丁是唯一不需要特殊授权的路径，代价是 DSH 升级会覆盖它——所以用「重新启用」开关而不是后台常驻服务。

如果 DSH 桌面壳将来把窗口几何开放给插件，本插件就可以退化为纯插件、不再改应用包。接口提案见 [docs/UPSTREAM-IPC.md](docs/UPSTREAM-IPC.md)。

## 测试

```sh
npm test
```

覆盖补丁引擎、Worker 异步重打包、主进程注入行为、宿主队列与双语 UI 的完整单测：打补丁确定性、独立 `width`/`height` 顺序匹配、`lib/main.js` 位于归档末尾、0-slack 归档（含/不含 `integrity`）、备份轮转与清理、正则/模板字面量边界、`asar` 越界与符号链接拦截、`Worker` 非阻塞与错误码透传、`.reset` 标记防退出写回与无存档保护、`v4` 大小屏切换尺寸夹紧、多屏布局明细排序与展示、`autoReapply` 自动平滑升级旧补丁、`refreshNow` 真实刷新、实时事件推送同步、新增错误码双语映射、诊断路径脱敏与剪贴板错误提示、`engines.dsh` 与 Cordis 4.3 双版本 `inject` 归一化兼容检查，以及 `state`/`status`/`region`/`controller` 与 `client` 行为测试（共 42 项检查）。执行 `ELECTRON_RUN_AS_NODE=1 <Electron 可执行文件> test/patch.test.mjs` 可额外走 Electron 自己的 asar 读取器。

## 环境要求

- macOS 上的 DSH 桌面版 `0.2.2-rc.1 ～ 0.4.x`（`engines.dsh`；0.3 起可从「设置 → 窗口记忆」直接打开，也在插件详情页里显示）。本地开发与测试需 Node 22+。

## 相关文档

- [更新日志](CHANGELOG.md)
- [插件详情说明](docs/DETAIL.md)
- [参与开发与发布规范](CONTRIBUTING.md)
- [上游窗口几何接口提案](docs/UPSTREAM-IPC.md)

## 许可

[MITNC-1.0](LICENSE)（MIT + No Claude）
