/**
 * 内核就绪保障：系统没装可用 DSH 时，启动前跑一次 bootstrap 补齐，
 * 而不是直接把「未找到内核」的错误页甩给用户。
 *
 * 背景：启动器过去只在「找不到 Electron」时才跑 bootstrap。若机器上已有
 * Node + Electron 却没有 dsh（postinst 跳过预下载、下载失败、离线机后补装
 * Electron 等），补齐步骤会被整个跳过，主进程探测内核失败后直接报错——
 * 与「缺失运行时自动检测下载」的设计相悖。这里在 spawn Electron 前补一次。
 *
 * 依赖注入 runBash / reloadConfig / detect，便于单测；本身不含进程操作。
 */
import { detectKernel } from './runtime-detect.js'

/** 用当前配置构造一次内核探测。 */
export function kernelCheckFromConfig(config) {
  return detectKernel({
    systemDsh: config?.launcher?.systemDsh ?? '',
    nodeBinDir: config?.launcher?.nodeBinDir ?? '',
  })
}

/**
 * 确保内核可用：探测不到就跑一次 bootstrap.sh install（缺失才下载，
 * 已装不覆盖），再重载配置重新探测。
 *
 * @param {object} opts
 * @param {object} opts.config 当前配置
 * @param {(config:object)=>{ok:boolean,reason?:string,path?:string}} [opts.detect]
 * @param {(script:string, args:string[])=>{status:number}} opts.runBash
 * @param {()=>object} opts.reloadConfig
 * @param {(msg:string)=>void} [opts.log]
 * @param {(msg:string)=>void} [opts.fail]
 * @param {string} [opts.bootstrapCommand] bootstrap.sh 的子命令，默认 install；
 *        launch.js 传 visible-install 以便在可见终端里显示下载进度。
 * @param {string} [opts.bootstrapHint] 补齐失败时给用户看的手动命令提示；
 *        默认 Linux 的 bash 命令，Windows 传 powershell 命令。
 * @returns {{config:object, check:object, bootstrapped:boolean, bootstrapStatus:number|null}}
 */
export function ensureKernel({
  config,
  detect = kernelCheckFromConfig,
  runBash,
  reloadConfig,
  log = () => {},
  fail = () => {},
  bootstrapCommand = 'install',
  bootstrapHint = 'bash tools/bootstrap.sh install',
}) {
  const first = detect(config)
  if (first?.ok) {
    return { config, check: first, bootstrapped: false, bootstrapStatus: null }
  }

  log('内核未就绪，正在补齐（国内源，仅首次下载，已装的不覆盖）…')
  const result = runBash('bootstrap.sh', [bootstrapCommand]) ?? {}
  if (result.status !== 0) {
    fail(`内核补齐失败，请检查网络后重试：${bootstrapHint}`)
  }

  let next = config
  try {
    next = reloadConfig()
  } catch (error) {
    fail(`重新读配置失败（继续用旧配置）：${error?.message ?? error}`)
  }
  const check = detect(next)
  return { config: next, check, bootstrapped: true, bootstrapStatus: result.status }
}
