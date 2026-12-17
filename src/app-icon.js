/**
 * 统一图标源：桌面、任务栏、菜单、托盘、窗口、通知全部指向这一处。
 *
 * 设计原则：单一 SVG 源（resources/icon.svg），多尺寸 PNG 由它导出
 * （resources/icons/icon-<size>.png）。任何位置都不再另画图标，也不再传
 * `nativeImage.createEmpty()` 那样的空图标——这正是图标不统一的根源。
 *
 * 纯函数、零 Electron 依赖，便于单测。
 * @module app-icon
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { isWindows } from './platform.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
/** 打包后 resources 与 src 同级；开发时也是同级。 */
export const RESOURCES_DIR = join(__dirname, '..', 'resources')

/** 本壳支持的图标尺寸（规格统一，桌面/任务栏/菜单按各自需要取用）。 */
export const ICON_SIZES = Object.freeze([16, 24, 32, 48, 64, 128, 256])

/** SVG 矢量源（hicolor/scalable 用）。 */
export function svgIconPath(baseDir = RESOURCES_DIR) {
  return join(baseDir, 'icon.svg')
}

/**
 * 某个尺寸的 PNG 路径。
 * @param {number} size
 */
export function pngIconPath(size = 256, baseDir = RESOURCES_DIR) {
  if (!ICON_SIZES.includes(size)) throw new RangeError(`不支持的图标尺寸：${size}`)
  return join(baseDir, 'icons', `icon-${size}.png`)
}

/**
 * 供 Electron BrowserWindow/Tray/Notification 使用的图标绝对路径。
 * 选 256 作窗口图标（高分屏清晰），托盘由调用方选 32（见 trayIconPath）。
 * 文件缺失时回退到 SVG（Electron Linux 也接受 SVG），再不行返回 null。
 * @param {number} size
 */
export function resolveIconPath(size = 256, platform = process.platform, baseDir = RESOURCES_DIR) {
  const png = pngIconPath(size, baseDir)
  if (existsSync(png)) return png
  const svg = svgIconPath(baseDir)
  if (existsSync(svg)) return svg
  // Windows 安装包（build-windows.mjs）只带 resources\win\app.ico，不带 icons/*.png
  // 或 icon.svg。托盘/窗口图标若只认 png/svg 就会返回 null，new Tray('') 抛异常
  // 被空 catch 吞掉 → Windows 版看起来「没有托盘」。回退到随包携带的 app.ico。
  if (isWindows(platform)) {
    const ico = join(baseDir, 'win', 'app.ico')
    if (existsSync(ico)) return ico
  }
  return null
}

/** 托盘图标（32px，Linux 托盘标准尺寸）。 */
export function trayIconPath() {
  return resolveIconPath(32)
}

/** 窗口图标（256px，任务栏/标题栏/ALT-TAB 都用它）。 */
export function windowIconPath() {
  return resolveIconPath(256)
}

/** freedesktop 桌面项主题的图标名（deb 把同一批图标装到 hicolor）。 */
export const DESKTOP_ICON_NAME = 'dsh-deepin-shell'
