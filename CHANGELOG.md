# Changelog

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
