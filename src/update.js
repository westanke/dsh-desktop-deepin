/**
 * Manual and scheduled update checks for the packaged shell.
 *
 * The installer is a Debian package, not an electron-updater archive, so the
 * update is: ask the GitHub/Gitee release feed, download the `.deb`, then hand
 * it to the desktop's package installer. Startup uses the same feed directly
 * (`startup-update.js`) and only shows a panel instead of a modal dialog.
 *
 * @module update
 */

import { app, dialog, shell } from 'electron'
import { getConfig, isInstalledLaunch } from './config.js'
import { discoverAppUpdate } from './app-update-feed.js'
import { downloadAppUpdate, launchDebInstaller } from './app-update-download.js'
import { classifyUpdateFailure, updateFailureDetail, updateFailureSummary } from './update-failure.js'
import { downloadState, updateState, updateStateChanged } from './update-state.js'
import { join } from 'node:path'

/**
 * Where the current update state is published.
 *
 * @type {(state: import('./update-state.js').UpdateState) => void}
 */
let publish = () => {}

/**
 * The state last published, so an unchanged tick is not re-sent.
 *
 * @type {import('./update-state.js').UpdateState | undefined}
 */
let lastPublished = undefined

/**
 * Points the updater's state at whatever renders it.
 *
 * @param {(state: import('./update-state.js').UpdateState) => void} sink - receives every change
 * @returns {void}
 */
export function setUpdateStateSink(sink) {
  publish = typeof sink === 'function' ? sink : () => {}
}

/**
 * @param {import('./update-state.js').UpdateState} state
 * @returns {void}
 */
function emit(state) {
  if (!updateStateChanged(lastPublished, state)) return
  lastPublished = state
  publish(state)
}

/**
 * @param {Record<string, any>} updates
 * @returns {{ provider: string; githubOwner: string; githubRepo: string; giteeOwner: string; giteeRepo: string }}
 */
function repositoryOptions(updates) {
  return {
    provider: typeof updates.provider === 'string' ? updates.provider : 'auto',
    githubOwner: typeof updates.owner === 'string' ? updates.owner : '',
    githubRepo: typeof updates.repo === 'string' ? updates.repo : '',
    giteeOwner: typeof updates.giteeOwner === 'string' ? updates.giteeOwner : '',
    giteeRepo: typeof updates.giteeRepo === 'string' ? updates.giteeRepo : '',
  }
}

/**
 * Checks for a newer release. With `interactive: false` it only publishes the
 * tray state and never opens a dialog; the scheduled check uses that form.
 *
 * @param {{ interactive?: boolean }} [options]
 * @returns {Promise<void>}
 */
export async function checkForUpdatesAndNotify(options = {}) {
  const interactive = options.interactive !== false
  if (!isInstalledLaunch()) {
    if (interactive) {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Check for updates',
        message: 'Updates are only checked in a packaged build.',
      })
    }
    return
  }

  const updates = getConfig().updates ?? {}
  if (updates.enabled !== true) {
    if (interactive) {
      await dialog.showMessageBox({
        type: 'info',
        title: '检查更新',
        message: `当前版本 v${app.getVersion()}。\n\n自动更新已在配置中关闭。`,
        buttons: ['好的'],
      })
    }
    return
  }

  emit(updateState({ phase: 'checking' }))
  /** @type {'check' | 'download' | 'install'} */
  let operation = 'check'
  try {
    const discovery = await discoverAppUpdate({
      ...repositoryOptions(updates),
      currentVersion: app.getVersion(),
      arch: process.arch,
      timeoutMs: 8_000,
    })
    const candidate = discovery.candidate
    if (candidate === null) {
      emit(updateState({ phase: 'idle' }))
      if (interactive) {
        const latest = discovery.release
        await dialog.showMessageBox({
          type: 'info',
          title: '已是最新版本',
          message: `当前运行 v${app.getVersion()}。`,
          detail: latest !== null && latest.version !== app.getVersion()
            ? `最新发布为 v${latest.version}，但没有适用于 ${process.arch} 的安装包。`
            : '',
          buttons: ['好的'],
          noLink: true,
        })
      }
      return
    }

    emit(updateState({ phase: 'available', version: candidate.version }))
    if (!interactive) return

    const notes = candidate.notes.length > 4_000
      ? `${candidate.notes.slice(0, 4_000)}\n\n…（更新说明已截断）`
      : candidate.notes
    const answer = await dialog.showMessageBox({
      type: 'info',
      title: `发现新版本 v${candidate.version}`,
      message: `当前 v${app.getVersion()}，可更新到 v${candidate.version}。`,
      detail: notes || '本次发布未附带更新说明。',
      buttons: ['下载并安装', '稍后'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    })
    if (answer.response !== 0) {
      emit(updateState({ phase: 'available', version: candidate.version }))
      return
    }

    operation = 'download'
    emit(downloadState(0, candidate.version))
    const download = await downloadAppUpdate({
      update: candidate,
      destinationDir: join(app.getPath('userData'), 'updates'),
      onProgress: (percent) => emit(downloadState(percent, candidate.version)),
    })
    emit(updateState({ phase: 'ready', version: candidate.version }))
    operation = 'install'
    emit(updateState({ phase: 'installing', version: candidate.version }))
    await launchDebInstaller(download.path, {
      openPath: (path) => shell.openPath(path),
    })
    emit(updateState({ phase: 'installing', version: candidate.version }))
    await dialog.showMessageBox({
      type: 'info',
      title: '安装程序已打开',
      message: `新版本 v${candidate.version} 的安装程序已启动。`,
      detail: '完成安装后请重新启动应用。',
      buttons: ['好的'],
      noLink: true,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const failure = { operation, message }
    emit(updateState({ phase: 'error', failure: classifyUpdateFailure(failure) }))
    if (interactive) {
      const detail = updateFailureDetail(message)
      await dialog.showMessageBox({
        type: 'warning',
        title: '更新失败',
        message: updateFailureSummary(failure),
        detail: detail === '' ? '' : `技术细节：\n${detail}`,
        buttons: ['好'],
        noLink: true,
      })
    }
  }
}
