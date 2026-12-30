# Changelog

## [1.3.0] - 2026-12-30

### 性能优化

- **尾部 64 KB 零解析快速查表（`lib/asar.js`）**：新增 `findEntrySpanFast`、`readEntriesFast` 与 `rawHeadersEqualExcept`，基于 RFC 8259 字符串转义感知扫描与 EOF 括号深度校验（防 `node_modules` 同名条目误命中），免除 6.18 MB header 的整树 `JSON.parse`；未命中尾部窗口时自动无缝回退完整解析。
- **Header 原地外科手术替换与原始 Buffer 校验（`lib/archive-ops.js`）**：APFS CoW 克隆后，仅在原 `/lib/main.js` 条目字节区间（约 244 B）内原位覆盖并用 `0x20` 补齐，保留 16 字节 pickle 封装不变，写放大降低逾万倍；`verifyArchive` 改为 C++ `Buffer.equals` 字节比对（免除 5 万节点递归对比），超出原区间或非 APFS 时自动回退完整序列化。
- **进程内 V8 `vm.Script` 语法校验（`lib/archive-ops.js`）**：`checkSyntax` 优先将顶层静态 `import`/`export {}`/`import.meta` 等行号映射后交给进程内 V8 编译校验（暖态 ~2 ms，告别每次拉起 Electron 子进程的 ~69 ms）；遇异常自动回退 `spawnSync(Electron, ['--check'])` 确保诊断准确与零误杀。
- **分层 `isBaselineFor` 内核级指纹凭据（`lib/archive-ops.js` / `lib/controller.js` / `lib/state.js`）**：先做原始 header 字节快速失配；写盘验签后在 `state.json` 记录双端 `stat` 指纹凭据（`baselineReceipt`），双端未被外部触碰时跳过重复读取 476 MB 正文；任一文件被修改即自动失效并回退全量逐字节比对。
- **主进程注入补丁 v5 运行时瘦身（`lib/region.js`）**：`readWindowState` 命中多屏 profile 时消除重复的 `restoreWindowBounds` 调用；`writeWindowState` 增加内存 `windowStateProfilesCache`，拖拽/缩放窗口期间零同步读盘（`.reset` 触发时同步清理）。
- **其余 I/O 与缓存收口**：`state.js` `readState()` 增加基于 `stat` 指纹的内存缓存；`writePatchedArchive` 在 `sameFile` 成立时跳过重复回读；`_tryRollbackFromBackup` 改用 APFS CoW 克隆。

### 冗余与死代码清理

- 移除未使用的 `readAsarEntry` 导入与 `readAsarJson` 导出，将未对外使用的 `verifyArchive` / `verifyWithElectronReader` 收敛为内部函数。
- 抽取 `walkEntryNode`（`lib/asar.js`）、`extractBrowserWindowDims`（`lib/source-patch.js`）、`guardRefusal` / `actionError`（`lib/controller.js`）消除重复逻辑。
- `client.js` 将 `ERROR_CODE_MAP` / `ANCHOR_KEY_MAP` / `ACTION_CODE_MAP` 提升为模块常量，合并 `renderLocalized` 中的重复格式化计算，并修复快速连点「复制诊断」时的定时器清理竞态。

### 兼容性验证

- 已完成 **DSH `0.4.0-rc.2`**（Electron `44.11.5` / Node `24.22.3`）真实安装包全链路兼容性验证与毫秒级基准测试，保持 `>=0.2.2-rc.1 <0.5.0` 范围不变。

### 说明

- 本版包含主进程补丁 **`v5`** 升级：已有 `v4` 及更早补丁的用户更新插件后，前往 **设置 → 窗口记忆** 点击 **「更新补丁」**（或开启 `autoReapply`）并按 **`⌘Q`** 重启即可生效。

## [1.2.0] - 2026-12-27

### 新增与优化

- **大小屏切换尺寸上限夹紧（补丁 v4）**：`lib/region.js` 升级至 `PATCH_VERSION = 4`；当外接高分屏拔线切回尚未记录过的小屏、或窗口宽高超过目标显示器 `workArea` 时，自动将恢复的 `width / height`（及必要时的 `x / y`）夹紧到目标屏工作区内，避免窗口撑出笔记本屏幕边界。
- **「清除记忆尺寸」无存档保护**：`resetGeometry()` 即使在 `window-state.json` 尚不存在时也写入 `.reset` 标记，防止首次退出时把当前窗口尺寸写盘。
- **设置页多屏布局明细展示**：`lib/status.js` 在 `statusData` 中透出按最近更新时间降序排列的 `profiles` 列表（最多 8 套）；设置页「多屏配置」行直接展示每套显示器拓扑及对应窗口尺寸（如 `1512×982 + 3840×2160 → 2200×1400 (最大化)`），支持中英双语。
- **`autoReapply` 自动平滑升级旧补丁**：开启「升级覆盖后自动重打补丁」且存在与当前应用版本匹配的官方备份时，检测到新版补丁（如 `v3 → v4`）会自动平滑升级，无需额外手动点击。

### 说明

- 本版包含主进程补丁 **`v4`** 升级：已有 `v3` 补丁的用户更新插件后，前往 **设置 → 窗口记忆** 点击 **「更新补丁」**（或开启 `autoReapply`）并按 **`⌘Q`** 重启即可生效。

## [1.1.1] - 2026-12-27

### 修复与加固

- **插件销毁时主动回收 Worker Thread**：`index.js` 在 `ctx.effect` 清理钩子中调用 `shutdownWorker()`，热重载或停用插件后立即释放后台线程。
- **补齐英文界面错误码映射**：`lib/patch-async.js` 超时错误新增 `worker_timeout` 错误码；`client.js` 补全 `backup_version_mismatch` 与 `worker_timeout` 的中英文文案映射，避免英文界面漏出中文。
- **高精度缓存键与非 APFS 空间预检**：`lib/status.js` 统一改用 `statSync(..., { bigint: true })`（`size:mtimeNs:ctimeNs:ino:dev`）与 `lib/asar.js` 对齐；`lib/archive-ops.js` 在非 APFS 回退流式拷贝前补检 `layout.fileSize + 64 MB` 可用空间。
- **清理过期旧版本备份**：新版本官方备份成功落盘后自动删除所有 `.bak.v*` 历史轮转副本（写入期间仍暂存旧备份防失败），避免应用包内长期留存约 235 MB 冗余文件。

### 体验与工程

- **设置页实时推送同步**：`client.js` 挂载时订阅 `ctx.remote.$on('settings/document-updated')`（保留自适应轮询作为兜底），操作完成瞬时唤醒刷新，外部 agent 调用 `window_keeper` 工具后页面也能自动同步。
- **CI 双版本对齐**：`.github/workflows/test.yml` 矩阵扩展为 `[ubuntu-latest, macos-latest] × Node [22, 24]`，与发布工作流及 Electron 运行时对齐。

### 说明

- 主进程补丁版本保持 `v3`，已安装 v3 的用户更新插件后无需重新打补丁或重启 DSH。

## [1.1.0] - 2026-12-27

### 变更

- **适配 DSH `0.4.0-rc.1` / `0.4.x`**：将 `package.json` 的 `engines.dsh` 从 `>=0.2.2-rc.1 <0.4.0` 放宽至 `>=0.2.2-rc.1 <0.5.0`，避免在 DSH 0.4 中被插件管理器按版本范围拦截。
- **完成 `0.4.0-rc.1` 全链路验证**：基于真实 `0.4.0-rc.1` 安装包与核心依赖验证主进程 `lib/main.js` 补丁安装、平滑升级与还原，以及 Cordis `4.3.0` 服务名归一化（`remote.settings` 自动归一化为 `remote:settings`，保持 `0.3.x` 与 `0.4.x` 双向兼容）、`SettingsController`、`tools.register` 与 `slots` 兼容性。

### 测试与文档

- **回归测试**：新增 `engines.dsh` 范围与 Cordis `4.3` 双版本 `inject` 归一化检查，并在 `client.js` 中补充兼容说明注释。
- **文档同步**：更新 `README.md` 与 `README.en.md` 中的 DSH 支持范围徽章、测试项计数与环境要求说明。

### 说明

- 主进程补丁版本保持 `v3`，已安装 v3 的用户无需重新打补丁（若 DSH 升级覆盖了 `app.asar`，点一次「重新启用」并 ⌘Q 重启即可）。

## [1.0.9] - 2026-12-20

### 优化与清理

- **删除死代码与状态冗余**：移除未使用的 `removeEntry`、`PATCH_MARKER`、`lang` 字段与多余内部导出；精简 `state.json` 中只写不读的 `asarSize`、`asarMtimeMs`、`lastResult`、`lastCheckedAt` 字段（读取旧文件时自动忽略）；补齐 `window_keeper` 工具描述中的 `reset_geometry` 动作。
- **控制器收尾逻辑合并**：将「清除尺寸 / 还原 / 重新启用 / 自动重打」四段重复的状态写入收尾抽成公共 `finishAction`，并收敛仅旧接口走的兼容分支与 `readHeader` 依赖；刷新状态时复用已读取的 state 数据。
- **归档头缓存复用**：`readAsarHeader` 按路径、大小、纳秒级修改/变更时间与 inode 缓存解析结果，重打包校验复用暂存归档 layout，Worker 直接返回 `fileSize`，减少一次打补丁/升级/还原中多遍解析 6 MB 归档目录的开销（实测同一归档连续 6 次读取：112.1 ms → 14.4 ms）。
- **过滤自身写配置触发的二次刷新**：宿主写回 `status` / `details` 等字段时在短窗口内忽略自身的 `settings/document-updated` 与 `loader/volatile-update` 事件，避免每次状态更新后多跑一轮完整刷新。
- **设置页响应体验**：操作后的开关状态轮询改为自适应间隔（前 1 秒 120 ms，随后 300 ms / 500 ms）并在 15 秒仍未确认时提示超时；勾选「升级覆盖后自动重打补丁」不再锁定全部按钮 400 ms；合并 `settings.section` 与旧版 `settings.plugins.tab` 的重复入口组件。实测「重新启用」反馈耗时 300.5 ms → 120.7 ms，自动重开关注销 401.0 ms → 2.4 ms，空闲刷新读取 `state.json` 次数 3 → 2。

### 说明

- 主进程补丁版本保持 `v3`，已安装 v3 的用户无需重新打补丁。

## [1.0.8] - 2026-12-18

### 修复

- **清除记忆尺寸防退出写回（补丁 v3）**：执行「清除记忆尺寸」或 `window_keeper(action: "reset_geometry")` 时，除删除 `window-state.json` 外额外写入同级 `.reset` 标记文件；主进程补丁 v3 在检测到 `.reset` 时跳过后续 `close` / `before-quit` / 移动缩放保存，并在下次启动读取时自动消费该标记、恢复默认窗口尺寸。已有 v2 补丁用户可在设置页点击「更新补丁」平滑升级。
- **「刷新」触发宿主真实重检**：新增 volatile 开关 `refreshNow`，设置页「刷新」按钮会触发宿主重新检查 `app.asar` 与 `window-state.json`（不再只读配置缓存），完成后自动复位。
- **过滤无关插件的配置变更事件**：宿主机 `settings/document-updated` 监听现按自身命名空间 `id` 过滤，不再被其他插件的状态写入频繁触发无效刷新。

### 优化

- **时间与明细展示**：设置页与详情文本中的「最近恢复」统一格式化为本地时间；结构化卡片补齐「保存时间」行；备份行标签改为「备份」，避免与「官方备份 · 版本」文案重复。
- **界面排版与图标**：插件详情页（`plugins.bundle.config`）配置区改为占满容器宽度；「命名空间原始值」区块补充边框、对比底色、自动换行与高度限制；操作反馈独立显示在状态行下方（单行摘要以 `·` 分隔）；为 DSH 0.3 设置侧栏注册专属单色图标（`settings.section.icon`）。
- **复制诊断增强**：导出内容新增插件自身版本号 `pluginVersion`，并对 `stateFilePath` 中的本机用户名做 `~` 脱敏；剪贴板不可用或写入失败时向界面展示可读错误，不再静默吞错。
- **发布包与文档同步**：将 `CHANGELOG.md` 加入 `package.json` 的 `files` 白名单；修正 `README.md`、`README.en.md`、`docs/DETAIL.md` 中 DSH 0.3 的插件入口路径（`插件 → 已安装 → 窗口记忆`），补全 `resetGeometryNow` / `refreshNow`、五个按钮与 `reset_geometry` 动作说明，并更新 `CONTRIBUTING.md` 测试命令为 `npm test`。

## [1.0.7] - 2026-12-17

### 文档

- 新增 `CHANGELOG.md`，记录 1.0.6 的 Trusted Publishing 发布验证与 desktop profile 升级验证结果。

## [1.0.6] - 2026-12-17

### 变更

- 新增 GitHub Actions npm Trusted Publishing 发布流程（`.github/workflows/publish.yml`），推送 `v*` 标签后通过 OIDC 自动发布并生成 provenance。

### 验证

- Trusted Publishing 实际发布成功（GitHub Actions run `49975472906`）：tag 与 `package.json` 版本校验、语法检查、全部 34 项测试和 OIDC `npm publish` 均通过，无需本地 OTP；npm 包已附带 SLSA provenance。
- desktop profile 已从 `1.0.5` 升级到 `1.0.6`，安装后的 `client.js` 与仓库文件 SHA-256 一致。
- 在 DSH `0.3.0-rc.3` 的 设置 → 窗口记忆 中验证：状态为「已启用」，补丁版本 `v2`，官方备份在位，窗口恢复为 `1797×1155 @ (665, 200)`。

## [1.0.5] - 2026-12-17

### 修复

- 适配 DSH `0.3.0-rc.3`：`client.js` 新增 `unwrapRemote`，解包 gateway 的 `RemoteResult`（`{ ok, value }` / `{ ok, error }`），修复设置页读写兼容问题。
