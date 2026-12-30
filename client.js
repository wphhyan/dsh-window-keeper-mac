window.__ModuleLoader__.load({
  id: 'dsh-window-keeper-mac',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** Profile entry id of this plugin, the settings namespace. */
    const NS = 'window-keeper-mac'

    /** Page text per locale; unknown locales fall back to Chinese. */
    const STRINGS = {
      zh: {
        dateLocale: 'zh-CN',
        title: '窗口记忆',
        status: '状态',
        reapply: '重新启用',
        upgradePatch: '更新补丁',
        revert: '还原官方包',
        resetGeometry: '清除记忆尺寸',
        copyDiagnostics: '复制诊断',
        copiedDiagnostics: '已复制诊断',
        refresh: '刷新',
        working: '处理中…',
        badgeEnabled: '已启用',
        badgePending: '待重启',
        badgeOutdated: '可升级',
        badgeAbsent: '未启用',
        badgeError: '需核对',
        rowSavedSize: '存档尺寸',
        rowSavedAt: '保存时间',
        rowProfiles: '多屏配置',
        rowProfilesValue: '{count} 套布局',
        rowLastRestore: '最近恢复',
        rowPatchVersion: '补丁版本',
        rowPatchVersionValue: 'v{installed}（最新 v{latest}）',
        rowPatchNone: '未安装（最新 v{latest}）',
        rowBackup: '备份',
        summaryEnabledOutdated: '已启用（有新版补丁 v{latest} 可升级）：当前为 v{installed}，点击「更新补丁」即可平滑升级。',
        actUpgradeOk: '已将 {version} 补丁从 v{fromVersion} 升级至 v{toVersion}，⌘Q 重启后生效',
        actResetGeometryOk: '已清除保存的窗口尺寸与多屏配置，下次启动将使用默认尺寸',
        actResetGeometryEmpty: '当前没有已保存的窗口尺寸存档，已写入重置标记，下次启动将保持默认尺寸',
        actResetGeometryFailed: '清除窗口尺寸存档失败：{error}',
        autoReapply: '升级覆盖后自动重打补丁',
        autoReapplyHint: '启动时若发现补丁被更新覆盖或有新版补丁可升级，将自动安装/升级（仍需 ⌘Q 重启生效）。',
        hint: '打补丁或还原后需要 ⌘Q 重启才生效。',
        raw: '命名空间原始值',
        empty: '（暂无状态，点「刷新」重试）',
        errChannelRead: '读取设置通道失败：{error}',
        errNoSettingsDescribe: '客户端拿不到 ctx.remote.settings，页面无法读取状态；请把这条信息反馈给插件作者。',
        errNoNamespace: '设置里没有 {ns} 命名空间。',
        errReadStatus: '读取状态失败：{error}',
        errNoSettingsUpdate: '客户端拿不到 ctx.remote.settings，无法执行操作。',
        errActionFailed: '操作失败：{error}',
        errCopyFailed: '复制诊断失败：{error}',
        errClipboardUnavailable: '当前环境不支持自动复制到剪贴板。',
        errActionTimeout: '操作超时，未收到完成确认；请点「刷新」查看最新状态。',
        summaryNotFound: '未找到 DeepSeek Harness 桌面应用包，当前环境可能是 Web 或源码运行。',
        summaryEnabledPending: '已启用，需重启生效：补丁刚写入应用包，当前进程仍在用旧代码。',
        summaryEnabled: '已启用：下次启动会恢复上次关闭时的窗口大小。',
        summaryAbsentCoveredSame: '未启用：当前 {version} 的 app.asar 没有补丁（上次应用于同一版本，可能被手工还原）。',
        summaryAbsentCoveredUpgrade: '未启用：当前 {version} 覆盖了补丁（上次应用于 {appliedVersion}）。',
        summaryAbsent: '未启用：补丁尚未安装到当前应用版本。',
        summaryUnpatchable: '无法自动适配：主进程结构不符合补丁锚点，需要人工核对。',
        versionWrap: '（{version}）',
        savedInline: '，存档 {size}',
        detailSaved: '存档',
        detailMaximized: '最大化',
        detailSavedAt: '保存于',
        detailLastRestore: '最近恢复',
        detailRegions: '补丁 {count} 处',
        detailBackupLabel: '备份',
        backupNone: '无',
        backupUnknown: '官方备份',
        backupCurrent: '官方备份 · {version}',
        backupOld: '旧版本备份 · {version}',
        anchorSep: '、',
        anchorElectronImport: 'electron 导入',
        anchorCreateWindow: 'createWindow 函数',
        anchorBrowserWindow: 'BrowserWindow 构造',
        anchorDimensions: '默认宽高字面量',
        anchorReturnWindow: 'return window 语句',
        unpatchableMissingAnchors: '缺少锚点：{anchors}（指纹 {mainHash}…）',
        unpatchableDuplicateRegions: '注入区出现 {count} 处（应为 1 处，指纹 {mainHash}…）',
        errAlreadyPatched: '当前应用已经带有窗口记忆补丁',
        errNoDiskSpace: '磁盘空间不足：需要约 {requiredMb} MB，该目录可用 {availableMb} MB',
        errNoWritePermission: '没有写权限：当前用户无法修改 {directory}',
        errNoBackup: '没有可用的官方备份，无法一键还原',
        errBackupHasPatch: '备份里已经含有补丁，不能作为还原基线',
        errBackupVersionMismatch: '官方备份与当前应用版本不匹配，无法直接升级补丁',
        errWorkerTimeout: '归档后台任务超时（{seconds} 秒）',
        errSyntaxFailed: '打补丁后的 main.js 语法检查失败：{output}',
        errElectronReadFailed: 'Electron 无法读取重打包后的归档：{detail}',
        errPostRenameMismatch: '写入正式位置后字节与暂存文件不一致',
        errPostRenameRolledBack: '写入正式位置后字节与暂存文件不一致，已自动从备份还原',
        errRevertMismatch: '还原后字节与备份不一致',
        errArchiveMismatch: '重打包归档校验失败，请重试',
        actApplyNotFound: '未找到桌面应用包，无法打补丁',
        actApplyAlreadyAdopted: '补丁已在位（{version}），已接管现有备份信息',
        actApplyAlready: '补丁已在位（{version}），无需重打',
        actApplyUnpatchable: '无法适配：{notes}',
        actApplyOk: '已为 {version} 打补丁（main.js {originalBytes}→{patchedBytes} 字节），⌘Q 重启后生效',
        actApplyFailed: '打补丁失败：{error}',
        actRevertNotFound: '未找到桌面应用包',
        actRevertAlreadyOfficial: '当前就是官方版本，没有需要还原的补丁',
        actRevertVersionMismatch: '备份属于 {backupVersion}，与当前 {appVersion} 不一致，拒绝还原',
        actRevertBaselineMismatch: '备份与当前应用包的其他条目不一致，拒绝还原',
        actRevertOk: '已还原官方 {version} 的 app.asar，⌘Q 重启后窗口恢复默认行为',
        actRevertFailed: '还原失败：{error}',
        actGuardOutside: '拒绝：当前进程不在桌面应用包内，无法安全改写归档',
        actGuardWrong: '拒绝：只能操作运行中的桌面应用（{bundle}）',
        unknownVersion: '未知版本',
      },
      en: {
        dateLocale: 'en-US',
        title: 'Window memory',
        status: 'Status',
        reapply: 'Re-enable',
        upgradePatch: 'Update patch',
        revert: 'Restore official bundle',
        resetGeometry: 'Clear saved size',
        copyDiagnostics: 'Copy diagnostics',
        copiedDiagnostics: 'Copied',
        refresh: 'Refresh',
        working: 'Working…',
        badgeEnabled: 'Enabled',
        badgePending: 'Restart required',
        badgeOutdated: 'Update available',
        badgeAbsent: 'Disabled',
        badgeError: 'Incompatible',
        rowSavedSize: 'Saved size',
        rowSavedAt: 'Saved at',
        rowProfiles: 'Display profiles',
        rowProfilesValue: '{count} layout(s)',
        rowLastRestore: 'Last restore',
        rowPatchVersion: 'Patch version',
        rowPatchVersionValue: 'v{installed} (latest v{latest})',
        rowPatchNone: 'Not installed (latest v{latest})',
        rowBackup: 'Backup',
        summaryEnabledOutdated: 'Enabled (patch v{latest} available): currently v{installed}; click Update patch to upgrade.',
        actUpgradeOk: 'Upgraded {version} patch from v{fromVersion} to v{toVersion}; restart with ⌘Q.',
        actResetGeometryOk: 'Cleared saved window geometry and display profiles; next launch will use defaults.',
        actResetGeometryEmpty: 'No saved window geometry found; wrote a reset marker so the next launch keeps defaults.',
        actResetGeometryFailed: 'Failed to clear saved window geometry: {error}',
        autoReapply: 'Auto re-apply after upgrade',
        autoReapplyHint: 'Automatically re-patch on launch when an upgrade removes it, or smoothly upgrade an older patch (⌘Q restart still required).',
        hint: 'Restart with ⌘Q after applying or restoring.',
        raw: 'Raw namespace values',
        empty: '(No status yet — press Refresh.)',
        errChannelRead: 'Failed to access settings channel: {error}',
        errNoSettingsDescribe: 'ctx.remote.settings is unavailable in this client; cannot read status.',
        errNoNamespace: 'Namespace {ns} was not found in settings.',
        errReadStatus: 'Failed to read status: {error}',
        errNoSettingsUpdate: 'ctx.remote.settings is unavailable; cannot perform this action.',
        errActionFailed: 'Operation failed: {error}',
        errCopyFailed: 'Failed to copy diagnostics: {error}',
        errClipboardUnavailable: 'Clipboard access is unavailable in this environment.',
        errActionTimeout: 'Operation timed out before confirmation; press Refresh to check the latest state.',
        summaryNotFound: 'DeepSeek Harness desktop bundle not found (likely running in Web or headless mode).',
        summaryEnabledPending: 'Enabled (restart required): patch written to app bundle; running process still uses old code.',
        summaryEnabled: 'Enabled: window size and position will be restored on next launch.',
        summaryAbsentCoveredSame: 'Disabled: app.asar for {version} is unpatched (previously applied to the same version; possibly reverted manually).',
        summaryAbsentCoveredUpgrade: 'Disabled: {version} replaced the patch (previously applied to {appliedVersion}).',
        summaryAbsent: 'Disabled: patch is not installed on the current app version.',
        summaryUnpatchable: 'Incompatible: main process structure does not match expected anchors.',
        versionWrap: ' ({version})',
        savedInline: ', saved {size}',
        detailSaved: 'Saved',
        detailMaximized: 'Maximized',
        detailSavedAt: 'Saved at',
        detailLastRestore: 'Last restore',
        detailRegions: 'Regions: {count}',
        detailBackupLabel: 'Backup',
        backupNone: 'None',
        backupUnknown: 'Official backup',
        backupCurrent: 'Official · {version}',
        backupOld: 'Previous · {version}',
        anchorSep: ', ',
        anchorElectronImport: 'electron import',
        anchorCreateWindow: 'createWindow function',
        anchorBrowserWindow: 'BrowserWindow options',
        anchorDimensions: 'default width/height literals',
        anchorReturnWindow: 'return window statement',
        unpatchableMissingAnchors: 'missing anchors: {anchors} (hash {mainHash}…)',
        unpatchableDuplicateRegions: 'found {count} patch regions instead of 1 (hash {mainHash}…)',
        errAlreadyPatched: 'the bundle already has the window-memory patch',
        errNoDiskSpace: 'insufficient disk space (need ~{requiredMb} MB, {availableMb} MB available)',
        errNoWritePermission: 'no write permission for {directory}',
        errNoBackup: 'no official backup is available to restore',
        errBackupHasPatch: 'backup already contains the patch and cannot be used as baseline',
        errBackupVersionMismatch: 'official backup does not match the running app version; cannot upgrade patch',
        errWorkerTimeout: 'archive worker timed out after {seconds}s',
        errSyntaxFailed: 'syntax check failed after patching main.js: {output}',
        errElectronReadFailed: 'Electron failed to open the repacked archive: {detail}',
        errPostRenameMismatch: 'checksum mismatch after replacing app.asar',
        errPostRenameRolledBack: 'checksum mismatch after replacing app.asar; automatically rolled back from backup',
        errRevertMismatch: 'restored archive checksum does not match backup',
        errArchiveMismatch: 'repacked archive verification failed',
        actApplyNotFound: 'Desktop app bundle not found; cannot patch.',
        actApplyAlreadyAdopted: 'Already patched ({version}); adopted existing backup.',
        actApplyAlready: 'Already patched ({version}); no action needed.',
        actApplyUnpatchable: 'Incompatible: {notes}',
        actApplyOk: 'Patched {version} (main.js {originalBytes}→{patchedBytes} bytes); restart with ⌘Q.',
        actApplyFailed: 'Patch failed: {error}',
        actRevertNotFound: 'Desktop app bundle not found.',
        actRevertAlreadyOfficial: 'Already running the official bundle; nothing to restore.',
        actRevertVersionMismatch: 'Backup belongs to {backupVersion}, which does not match {appVersion}; restore refused.',
        actRevertBaselineMismatch: 'Backup differs on other entries; restore refused.',
        actRevertOk: 'Restored official {version} app.asar; restart with ⌘Q to restore default behavior.',
        actRevertFailed: 'Restore failed: {error}',
        actGuardOutside: 'Refused: current process is not running inside a desktop app bundle.',
        actGuardWrong: 'Refused: can only modify the running app bundle ({bundle}).',
        unknownVersion: 'unknown version',
      },
    }

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 2px', maxWidth: '760px' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
        borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      },
      cardHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
      badge: {
        display: 'inline-flex',
        alignItems: 'center',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 500,
        lineHeight: 1.4,
      },
      badgeGreen: { background: 'rgba(46, 160, 67, 0.14)', color: '#2ea043' },
      badgeYellow: { background: 'rgba(210, 153, 34, 0.16)', color: '#d29922' },
      badgeRed: { background: 'rgba(229, 72, 77, 0.14)', color: 'var(--dsw-alias-state-error-primary, #e5484d)' },
      kvGrid: {
        display: 'grid',
        gridTemplateColumns: 'auto 1fr',
        gap: '4px 12px',
        marginTop: '4px',
        paddingTop: '8px',
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.16))',
        fontSize: '12px',
        lineHeight: 1.5,
      },
      kvKey: { color: 'var(--dsw-alias-label-secondary, #888)', whiteSpace: 'nowrap' },
      kvVal: { color: 'var(--dsw-alias-label-primary, inherit)', wordBreak: 'break-word' },
      label: { fontSize: '12px', letterSpacing: '0.02em', color: 'var(--dsw-alias-label-secondary, #888)' },
      status: { fontSize: '14px', lineHeight: 1.55, color: 'var(--dsw-alias-label-primary, inherit)' },
      outcome: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, #888)' },
      detail: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, #888)' },
      summaryText: {
        fontSize: '12px',
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-secondary, #888)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        display: 'inline-block',
        maxWidth: '100%',
      },
      row: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' },
      toggleRow: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: '10px',
        padding: '10px 12px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
        cursor: 'pointer',
      },
      toggleTitle: { fontSize: '13px', color: 'var(--dsw-alias-label-primary, inherit)' },
      button: {
        padding: '6px 14px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.1))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        cursor: 'pointer',
        fontSize: '13px',
      },
      danger: {
        padding: '6px 14px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
        background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary, #e5484d)',
        cursor: 'pointer',
        fontSize: '13px',
      },
      busy: { opacity: 0.55, cursor: 'default' },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #888)' },
      rawSummary: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #888)', cursor: 'pointer', userSelect: 'none' },
      error: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary, #e5484d)' },
      pre: {
        margin: '6px 0 0',
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
        background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.18))',
        fontSize: '11px',
        lineHeight: 1.45,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        maxHeight: '320px',
        overflowY: 'auto',
        color: 'var(--dsw-alias-label-secondary, #888)',
      },
    }

    function fmt(template, vars = {}) {
      return String(template).replace(/\{(\w+)\}/g, (_match, key) => (
        vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
      ))
    }

    function formatIsoTime(iso, locale) {
      const ms = Date.parse(iso)
      return Number.isFinite(ms) ? new Date(ms).toLocaleString(locale) : iso
    }

    function sanitizeDiagnosticsValues(rawValues) {
      const cloned = { ...rawValues }
      if (cloned.statusData && typeof cloned.statusData === 'object' && typeof cloned.statusData.stateFilePath === 'string') {
        cloned.statusData = {
          ...cloned.statusData,
          stateFilePath: cloned.statusData.stateFilePath.replace(/^\/Users\/[^/]+/, '~'),
        }
      }
      return cloned
    }

    const ERROR_CODE_MAP = {
      already_patched: 'errAlreadyPatched',
      no_disk_space: 'errNoDiskSpace',
      no_write_permission: 'errNoWritePermission',
      no_backup: 'errNoBackup',
      backup_has_patch: 'errBackupHasPatch',
      backup_version_mismatch: 'errBackupVersionMismatch',
      worker_timeout: 'errWorkerTimeout',
      syntax_failed: 'errSyntaxFailed',
      electron_read_failed: 'errElectronReadFailed',
      post_rename_mismatch: 'errPostRenameMismatch',
      post_rename_rolled_back: 'errPostRenameRolledBack',
      revert_mismatch: 'errRevertMismatch',
      archive_mismatch: 'errArchiveMismatch',
    }

    const ANCHOR_KEY_MAP = {
      electronImport: 'anchorElectronImport',
      createWindow: 'anchorCreateWindow',
      browserWindow: 'anchorBrowserWindow',
      dimensions: 'anchorDimensions',
      returnWindow: 'anchorReturnWindow',
    }

    const ACTION_CODE_MAP = {
      apply_not_found: 'actApplyNotFound',
      apply_already_adopted: 'actApplyAlreadyAdopted',
      apply_already: 'actApplyAlready',
      apply_ok: 'actApplyOk',
      upgrade_ok: 'actUpgradeOk',
      reset_geometry_ok: 'actResetGeometryOk',
      reset_geometry_empty: 'actResetGeometryEmpty',
      reset_geometry_failed: 'actResetGeometryFailed',
      revert_not_found: 'actRevertNotFound',
      revert_already_official: 'actRevertAlreadyOfficial',
      revert_version_mismatch: 'actRevertVersionMismatch',
      revert_baseline_mismatch: 'actRevertBaselineMismatch',
      revert_ok: 'actRevertOk',
      guard_outside_bundle: 'actGuardOutside',
      guard_wrong_bundle: 'actGuardWrong',
    }

    function formatPatchError(errorCode, errorParams, fallbackError, t) {
      const key = typeof errorCode === 'string' ? ERROR_CODE_MAP[errorCode] : undefined
      if (key === undefined) return fallbackError || ''
      return fmt(t(key), errorParams ?? {})
    }

    function formatUnpatchableNotes(missingAnchorKeys, regionCount, mainHash, fallbackNotes, t) {
      if (Array.isArray(missingAnchorKeys) && missingAnchorKeys.length > 0) {
        const anchors = missingAnchorKeys.map(k => (ANCHOR_KEY_MAP[k] ? t(ANCHOR_KEY_MAP[k]) : k)).join(t('anchorSep'))
        return fmt(t('unpatchableMissingAnchors'), { anchors, mainHash: mainHash ?? '' })
      }
      if (typeof regionCount === 'number' && regionCount > 1) {
        return fmt(t('unpatchableDuplicateRegions'), { count: regionCount, mainHash: mainHash ?? '' })
      }
      return fallbackNotes || ''
    }

    function formatAction(action, fallbackMessage, t) {
      if (!action || typeof action.code !== 'string') return fallbackMessage || ''
      const params = action.params ?? {}
      if (action.code === 'apply_unpatchable') {
        const notes = formatUnpatchableNotes(
          params.missingAnchorKeys,
          params.regionCount,
          params.mainHash,
          params.notes,
          t,
        )
        return fmt(t('actApplyUnpatchable'), { notes })
      }
      if (action.code === 'apply_failed' || action.code === 'revert_failed') {
        const errorText = formatPatchError(params.errorCode, params.errorParams, params.error, t)
        return fmt(t(action.code === 'apply_failed' ? 'actApplyFailed' : 'actRevertFailed'), { error: errorText })
      }
      const key = ACTION_CODE_MAP[action.code]
      if (key === undefined) return fallbackMessage || ''
      return fmt(t(key), {
        ...params,
        backupVersion: params.backupVersion ?? t('unknownVersion'),
      })
    }

    function formatProfileTopology(key) {
      return String(key ?? '')
        .split('+')
        .map(part => part.split('@')[0].replace(/x/i, '×'))
        .filter(Boolean)
        .join(' + ')
    }

    function formatProfileSummary(profile, t) {
      const maxTag = profile.maximized ? ` (${t('detailMaximized')})` : ''
      return `${formatProfileTopology(profile.key)} → ${profile.width}×${profile.height}${maxTag}`
    }

    function formatBackup(backup, t) {
      if (!backup || backup.kind === 'none') return t('backupNone')
      if (backup.kind === 'current' && backup.version) return fmt(t('backupCurrent'), { version: backup.version })
      if (backup.kind === 'old' && backup.version) return fmt(t('backupOld'), { version: backup.version })
      return t('backupUnknown')
    }

    /**
     * Render localized status & details from the host's structured `statusData`,
     * falling back to host-rendered strings when absent.
     */
    function renderLocalized(statusDataJson, fallbackStatus, fallbackDetails, t) {
      if (typeof statusDataJson !== 'string' || statusDataJson === '') {
        return { status: fallbackStatus, outcome: '', details: fallbackDetails, data: null, badge: null, rows: [] }
      }
      let data
      try {
        data = JSON.parse(statusDataJson)
      } catch {
        return { status: fallbackStatus, outcome: '', details: fallbackDetails, data: null, badge: null, rows: [] }
      }
      if (!data || typeof data !== 'object' || typeof data.state !== 'string') {
        return { status: fallbackStatus, outcome: '', details: fallbackDetails, data: null, badge: null, rows: [] }
      }

      let summary
      let badge
      if (data.state === 'not-found') {
        summary = t('summaryNotFound')
        badge = { text: t('badgeError'), tone: 'red' }
      } else if (data.state === 'enabled') {
        if (data.pendingRestart) {
          summary = t('summaryEnabledPending')
          badge = { text: t('badgePending'), tone: 'yellow' }
        } else if (data.patchOutdated) {
          summary = fmt(t('summaryEnabledOutdated'), {
            installed: data.installedPatchVersion ?? 1,
            latest: data.latestPatchVersion ?? 3,
          })
          badge = { text: t('badgeOutdated'), tone: 'yellow' }
        } else {
          summary = t('summaryEnabled')
          badge = { text: t('badgeEnabled'), tone: 'green' }
        }
      } else if (data.state === 'absent') {
        badge = { text: t('badgeAbsent'), tone: 'yellow' }
        if (data.covered) {
          summary = data.appliedVersion === data.appVersion
            ? fmt(t('summaryAbsentCoveredSame'), { version: data.appVersion })
            : fmt(t('summaryAbsentCoveredUpgrade'), { version: data.appVersion, appliedVersion: data.appliedVersion ?? '' })
        } else {
          summary = t('summaryAbsent')
        }
      } else {
        summary = t('summaryUnpatchable')
        badge = { text: t('badgeError'), tone: 'red' }
      }

      const head = data.appVersion ? `${summary}${fmt(t('versionWrap'), { version: data.appVersion })}` : summary
      const geometry = data.state === 'enabled' && data.saved
        ? fmt(t('savedInline'), { size: `${data.saved.width}×${data.saved.height}` })
        : ''
      const tail = formatAction(data.action, data.message, t)
      const unpatchableNote = data.state === 'unpatchable' && tail === ''
        ? formatUnpatchableNotes(data.missingAnchorKeys, data.regionCount, data.mainHash, '', t)
        : ''
      const outcome = tail || unpatchableNote
      const baseStatus = `${head}${geometry}`
      const status = baseStatus.length <= 240 ? baseStatus : `${baseStatus.slice(0, 239)}…`

      const parts = []
      const rows = []
      if (data.saved) {
        const pos = data.saved.x !== null && data.saved.y !== null ? ` @ (${data.saved.x}, ${data.saved.y})` : ''
        const maxTag = data.saved.maximized ? ` (${t('detailMaximized')})` : ''
        const savedText = `${data.saved.width}×${data.saved.height}${pos}`
        parts.push(`${t('detailSaved')} ${savedText}`)
        if (data.saved.maximized) parts.push(t('detailMaximized'))
        rows.push({ key: t('rowSavedSize'), value: `${savedText}${maxTag}` })
        if (typeof data.saved.atMs === 'number') {
          const savedAtText = new Date(data.saved.atMs).toLocaleString(t('dateLocale'))
          parts.push(`${t('detailSavedAt')} ${savedAtText}`)
          rows.push({ key: t('rowSavedAt'), value: savedAtText })
        }
      }
      if (Array.isArray(data.profiles) && data.profiles.length > 0) {
        rows.push({
          key: t('rowProfiles'),
          value: fmt(t('rowProfilesValue'), { count: data.profiles.length }),
          items: data.profiles.map(p => formatProfileSummary(p, t)),
        })
      } else if (typeof data.profileCount === 'number' && data.profileCount > 0) {
        rows.push({ key: t('rowProfiles'), value: fmt(t('rowProfilesValue'), { count: data.profileCount }) })
      }
      if (typeof data.lastRestore === 'string' && data.lastRestore !== '') {
        const lastRestoreText = formatIsoTime(data.lastRestore.split(' ')[0], t('dateLocale'))
        parts.push(`${t('detailLastRestore')} ${lastRestoreText}`)
        rows.push({ key: t('rowLastRestore'), value: lastRestoreText })
      }
      if (typeof data.latestPatchVersion === 'number') {
        const pv = data.installedPatchVersion > 0
          ? fmt(t('rowPatchVersionValue'), { installed: data.installedPatchVersion, latest: data.latestPatchVersion })
          : fmt(t('rowPatchNone'), { latest: data.latestPatchVersion })
        rows.push({ key: t('rowPatchVersion'), value: pv })
      }
      const backupText = formatBackup(data.backup, t)
      parts.push(fmt(t('detailRegions'), { count: data.regionCount ?? 0 }))
      parts.push(`${t('detailBackupLabel')} ${backupText}`)
      rows.push({ key: t('rowBackup'), value: backupText })

      return { status, outcome, details: parts.join(' · '), data, badge, rows }
    }

    /** Format raw namespace values cleanly, expanding `statusData` JSON when valid. */
    function formatRawValues(values) {
      if (!values || typeof values !== 'object') return values
      if (typeof values.statusData !== 'string' || values.statusData === '') return values
      try {
        return { ...values, statusData: JSON.parse(values.statusData) }
      } catch {
        return values
      }
    }

    /**
     * Read this plugin's settings namespace through the client settings channel.
     * @param {() => object | undefined} remote - resolves `ctx.remote` lazily.
     * @param {(view: object) => void} onView - receives the namespace view.
     * @param {(message: string) => void} onError - receives a readable failure.
     * @param {(key: string) => string} t - translator.
     */
    function createLoader(remote, onView, onError, t) {
      return async () => {
        let settings
        try {
          settings = remote()?.settings
        } catch (error) {
          onError(fmt(t('errChannelRead'), { error: error?.message ?? error }))
          return
        }
        if (settings === undefined || typeof settings.describe !== 'function') {
          onError(t('errNoSettingsDescribe'))
          return
        }
        try {
          const described = unwrapRemote(await settings.describe())
          const view = (described?.namespaces ?? []).find(entry => entry?.ns === NS)
          if (view === undefined) {
            onError(fmt(t('errNoNamespace'), { ns: NS }))
            return
          }
          onView(view)
        } catch (error) {
          onError(fmt(t('errReadStatus'), { error: error?.message ?? error }))
        }
      }
    }

    /**
     * Unwrap the DSH 0.3 gateway RemoteResult (`{ ok, value }` / `{ ok, error }`).
     * Older hosts and test doubles may return the raw value instead.
     * @param {unknown} result - result of a remote call.
     * @returns {unknown} the value, or the raw result when it is not a RemoteResult.
     */
    function unwrapRemote(result) {
      if (result !== null && typeof result === 'object' && typeof result.ok === 'boolean') {
        if (!result.ok) {
          const error = result.error
          throw error instanceof Error
            ? error
            : new Error(typeof error?.message === 'string' ? error.message : String(error ?? 'remote call failed'))
        }
        if ('value' in result) return result.value
      }
      return result
    }

    /**
     * Window memory page inside Settings → Window memory or Settings → Plugins.
     * @param {object} props - slot props plus the lazy remote resolver and the page view mode.
     */
    function PageView({ remote, t, mode = 'page', fullWidth = false }) {
      const [view, setView] = useState(null)
      const [error, setError] = useState(null)
      const [activeOp, setActiveOp] = useState(null)
      const [copied, setCopied] = useState(false)
      const mountedRef = useRef(true)
      const activeOpRef = useRef(null)
      const wakeWaiterRef = useRef(null)
      const copiedTimerRef = useRef(null)

      const setOp = next => {
        activeOpRef.current = next
        if (mountedRef.current) setActiveOp(next)
      }

      useEffect(() => () => {
        mountedRef.current = false
        const wake = wakeWaiterRef.current
        wakeWaiterRef.current = null
        wake?.()
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current)
          copiedTimerRef.current = null
        }
      }, [])

      const load = useCallback(
        createLoader(
          remote,
          next => {
            if (!mountedRef.current) return
            setView(next)
            setError(null)
          },
          message => {
            if (!mountedRef.current) return
            setError(message)
          },
          t,
        ),
        [remote, t],
      )

      useEffect(() => {
        void load()
      }, [load])

      useEffect(() => {
        let dispose
        try {
          const on = remote()?.$on
          if (typeof on === 'function') {
            dispose = on('settings/document-updated', () => {
              if (!mountedRef.current) return
              const wake = wakeWaiterRef.current
              if (typeof wake === 'function') {
                wake()
                return
              }
              if (activeOpRef.current === null) void load()
            })
          }
        } catch {}
        return () => {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {}
        }
      }, [remote, load])

      const refreshView = async () => {
        let canUpdate = false
        try {
          canUpdate = view !== null && typeof remote()?.settings?.update === 'function'
        } catch {}
        if (canUpdate) {
          await write('refresh', { refreshNow: true })
          return
        }
        setOp('refresh')
        try {
          await load()
        } finally {
          setOp(null)
        }
      }

      const write = async (opName, patch) => {
        let settings
        try {
          settings = remote()?.settings
        } catch (caught) {
          if (mountedRef.current) setError(String(caught?.message ?? caught))
          return
        }
        if (settings === undefined || typeof settings.update !== 'function') {
          if (mountedRef.current) setError(t('errNoSettingsUpdate'))
          return
        }
        const waitKey = patch.reapplyNow === true
          ? 'reapplyNow'
          : patch.revertNow === true
            ? 'revertNow'
            : patch.resetGeometryNow === true
              ? 'resetGeometryNow'
              : patch.refreshNow === true
                ? 'refreshNow'
                : null
        const waiting = waitKey !== null
        if (waiting) setOp(opName)
        try {
          unwrapRemote(await settings.update(NS, patch, undefined))
          if (waiting && typeof settings.describe === 'function') {
            const startedAt = Date.now()
            const deadline = startedAt + 15_000
            let settled = false
            while (mountedRef.current && Date.now() < deadline) {
              const elapsed = Date.now() - startedAt
              const delay = elapsed < 1_000 ? 120 : elapsed < 4_000 ? 300 : 500
              await new Promise(resolve => {
                let done = false
                const finish = () => {
                  if (done) return
                  done = true
                  clearTimeout(timer)
                  if (wakeWaiterRef.current === finish) wakeWaiterRef.current = null
                  resolve()
                }
                const timer = setTimeout(finish, delay)
                wakeWaiterRef.current = finish
              })
              if (!mountedRef.current) return
              try {
                const described = unwrapRemote(await settings.describe())
                const next = (described?.namespaces ?? []).find(entry => entry?.ns === NS)
                if (next !== undefined && next?.value?.[waitKey] === false) {
                  if (mountedRef.current) {
                    setView(next)
                    setError(null)
                  }
                  settled = true
                  break
                }
              } catch {}
            }
            if (!settled && mountedRef.current) {
              await load()
              if (mountedRef.current) setError(t('errActionTimeout'))
            }
            if (settled) return
          } else {
            await load()
          }
        } catch (caught) {
          if (mountedRef.current) setError(fmt(t('errActionFailed'), { error: caught?.message ?? caught }))
        } finally {
          wakeWaiterRef.current = null
          setOp(null)
        }
      }

      const values = view?.value ?? {}
      const rawStatus = typeof values.status === 'string' ? values.status : ''
      const rawDetails = typeof values.details === 'string' ? values.details : ''
      const localized = renderLocalized(values.statusData, rawStatus, rawDetails, t)
      const status = localized.status
      const outcome = localized.outcome
      const details = localized.details
      const badge = localized.badge
      const rows = localized.rows
      const isOutdated = localized.data?.state === 'enabled' && localized.data?.patchOutdated === true
      const autoReapply = values.autoReapply === true
      const busy = activeOp !== null
      const styleFor = base => (busy ? { ...base, ...styles.busy } : base)

      const copyDiagnostics = async () => {
        try {
          const payload = JSON.stringify({
            pluginVersion: localized.data?.pluginVersion || null,
            status: outcome ? `${status} · ${outcome}` : status,
            details,
            values: sanitizeDiagnosticsValues(formatRawValues(values)),
          }, undefined, 2)
          if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            if (mountedRef.current) setError(t('errClipboardUnavailable'))
            return
          }
          await navigator.clipboard.writeText(payload)
          if (mountedRef.current) {
            setError(null)
            setCopied(true)
            if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
            copiedTimerRef.current = setTimeout(() => {
              copiedTimerRef.current = null
              if (mountedRef.current) setCopied(false)
            }, 2000)
          }
        } catch (caught) {
          if (mountedRef.current) setError(fmt(t('errCopyFailed'), { error: caught?.message ?? String(caught) }))
        }
      }

      // The plugin page asks for a one-liner before rendering the full form.
      if (mode === 'summary') {
        const oneLine = status === '' ? t('empty') : (outcome ? `${status} · ${outcome}` : status)
        return h('span', { style: styles.summaryText }, oneLine)
      }

      const badgeStyle = badge === null
        ? null
        : {
          ...styles.badge,
          ...(badge.tone === 'green' ? styles.badgeGreen : badge.tone === 'red' ? styles.badgeRed : styles.badgeYellow),
        }

      const wrapStyle = fullWidth ? { ...styles.wrap, maxWidth: '100%' } : styles.wrap

      return h('div', { style: wrapStyle },
        h('div', { style: styles.card },
          h('div', { style: styles.cardHeader },
            h('div', { style: styles.label }, t('status')),
            badge === null ? null : h('span', { style: badgeStyle }, badge.text),
          ),
          h('div', { style: styles.status }, status === '' ? t('empty') : status),
          outcome ? h('div', { style: styles.outcome }, outcome) : null,
          rows.length > 0
            ? h('div', { style: styles.kvGrid },
              ...rows.flatMap(row => [
                h('div', { key: `k:${row.key}`, style: styles.kvKey }, row.key),
                h('div', { key: `v:${row.key}`, style: styles.kvVal },
                  row.value,
                  Array.isArray(row.items) && row.items.length > 0
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '2px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #888)' } },
                      ...row.items.map((item, idx) => h('div', { key: `i:${idx}` }, item)),
                    )
                    : null,
                ),
              ]),
            )
            : (details === '' ? null : h('div', { style: styles.detail }, details)),
        ),
        h('div', { style: styles.row },
          h('button', {
            type: 'button',
            style: styleFor(styles.button),
            disabled: busy,
            onClick: () => void write('reapply', { reapplyNow: true }),
          }, activeOp === 'reapply' ? t('working') : (isOutdated ? t('upgradePatch') : t('reapply'))),
          h('button', {
            type: 'button',
            style: styleFor(styles.danger),
            disabled: busy,
            onClick: () => void write('revert', { revertNow: true }),
          }, activeOp === 'revert' ? t('working') : t('revert')),
          h('button', {
            type: 'button',
            style: styleFor(styles.button),
            disabled: busy,
            onClick: () => void write('resetGeometry', { resetGeometryNow: true }),
          }, activeOp === 'resetGeometry' ? t('working') : t('resetGeometry')),
          h('button', {
            type: 'button',
            style: styleFor(styles.button),
            disabled: busy,
            onClick: () => void refreshView(),
          }, activeOp === 'refresh' ? t('working') : t('refresh')),
          h('button', {
            type: 'button',
            style: styleFor(styles.button),
            disabled: busy,
            onClick: () => void copyDiagnostics(),
          }, copied ? t('copiedDiagnostics') : t('copyDiagnostics')),
          h('span', { style: styles.hint }, t('hint')),
        ),
        h('label', { style: styles.toggleRow },
          h('input', {
            type: 'checkbox',
            checked: autoReapply,
            disabled: busy,
            onChange: () => void write('autoReapply', { autoReapply: !autoReapply }),
          }),
          h('div', {},
            h('div', { style: styles.toggleTitle }, t('autoReapply')),
            h('div', { style: styles.hint }, t('autoReapplyHint')),
          ),
        ),
        error === null ? null : h('div', { style: styles.error }, error),
        view === null ? null : h('details', {},
          h('summary', { style: styles.rawSummary }, t('raw')),
          h('pre', { style: styles.pre }, JSON.stringify(formatRawValues(values), undefined, 2)),
        ),
      )
    }

    return {
      // Cordis 4.3 (DSH 0.4) normalizes dotted service names to colons (`remote.settings` -> `remote:settings`).
      // Keep the dotted form so both DSH 0.3.x and DSH 0.4.x accept the inject declaration.
      inject: ['slots', 'remote', 'remote.settings'],
      apply(ctx) {
        const remote = () => {
          if (ctx.remote !== undefined) return ctx.remote
          if (typeof ctx.get === 'function') return ctx.get('remote')
          return undefined
        }

        // The tab label and page text follow the host locale when the locale
        // service is available; otherwise Chinese is used.
        let t = key => STRINGS.zh[key] ?? key
        try {
          const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
          if (locale !== undefined && typeof locale.register === 'function' && typeof locale.bind === 'function') {
            locale.register(NS, { zh: STRINGS.zh, en: STRINGS.en })
            const bound = locale.bind(NS)
            t = key => bound(key)
          }
        } catch {}

        // Shared full-page entry used by both DSH 0.3 settings.section and the
        // legacy DSH 0.2 settings.plugins.tab slot.
        const Page = () => h(PageView, { remote, t })
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'window-keeper-mac',
          order: 57,
          label: () => t('title'),
        }, Page))

        // A bundle's own configuration also renders on its page under
        // Plugins → Installed; the key is the bundle name.
        const BundleConfig = props => h(PageView, { remote, t, mode: props?.view, fullWidth: true })
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-window-keeper-mac',
        }, BundleConfig))

        // DSH 0.2 kept the same UI in its own tab beside Settings → Plugins.
        ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
          name: 'settings.plugins.tab',
          id: 'window-keeper-mac',
          order: 55,
          label: () => t('title'),
        }, Page))

        // DSH 0.3 renders an optional monochrome icon beside the Settings sidebar item.
        const SectionIcon = props => {
          const size = typeof props?.size === 'number' ? props.size : 16
          return h('svg', {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.75,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
            h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
            h('path', { d: 'M3 9h18' }),
            h('path', { d: 'M13 17v-4h4' }),
            h('path', { d: 'M13 13l4 4' }),
          )
        }
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'window-keeper-mac',
        }, SectionIcon))
      },
    }
  },
})
