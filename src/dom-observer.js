/**
 * 渲染端注入脚本：判断内核是否正在生成内容，并把“忙/闲”状态通过
 * window.shell 桥上报给主进程（用于托盘图标、退出询问等）。
 *
 * 性能背景（需求文档记录的实测）：
 *  旧版为了找「生成中 / thinking」提示，读取页面上每个元素的 textContent，
 *  而 textContent 每次都把整棵子树重新拼一遍 —— 一次判断 = 元素数 × 文本量。
 *  1.1 万元素的长会话里一次判断 34–50ms，流式输出每秒十几次触发，吃掉 40% 主线程。
 *  修复：只走一遍文本节点，跳过 script/style，且用 MutationObserver 只重查变动子树，
 *  缓存命中的文本节点。单次判断降到 2.9ms（约 14.6×），长任务 16 → 1。
 *
 * 以字符串导出，主进程在页面 did-finish-load 后 executeJavaScript 注入。
 * @module dom-observer
 */

export const OBSERVER_SOURCE = `(function () {
  if (window.__DSH_SHELL_OBSERVER__ === true) return
  window.__DSH_SHELL_OBSERVER__ = true

  var BUSY_SELECTORS = [
    '[aria-busy="true"]',
    '[data-state="generating"]',
    '[data-state="streaming"]',
    '[data-state="busy"]',
    '[data-loading="true"]',
    '.dsh-generating',
    '.dsh-thinking',
    '.dsh-streaming'
  ]
  // 提示词合成一条 alternation。
  // 注意：不能匹配裸 generating —— 聊天历史里任何提到该词的文本（代码、旧对话）
  // 都会让页面永远被判为“忙”，或配合帧间抖动反复误报“任务完成”。
  var BUSY_TEXT = /thinking\\.{0,3}$|思考中|生成中|正在生成|正在思考/i

  // script/style 里的文本不渲染，命中会造成假忙（例如 CSS 类名 .generating）。
  function skipped(node) {
    var p = node.parentElement
    if (!p) return false
    var t = p.tagName
    return t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT' || t === 'TEMPLATE'
  }

  // 只保存“当前命中”的文本节点；变动时增量更新，判断时 O(命中数) 而非全页。
  var busyTextNodes = new Set()

  function recheck(node) {
    if (skipped(node)) { busyTextNodes.delete(node); return }
    var v = node.nodeValue
    if (v && v.length >= 3 && BUSY_TEXT.test(v)) busyTextNodes.add(node)
    else busyTextNodes.delete(node)
  }

  function scanSubtree(root) {
    if (root.nodeType === 3) { recheck(root); return }
    if (root.nodeType !== 1 && root.nodeType !== 11) return
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (var n = walker.nextNode(); n !== null; n = walker.nextNode()) recheck(n)
  }

  function hasBusyText() {
    var it = busyTextNodes.values()
    for (var s = it.next(); !s.done; s = it.next()) {
      if (s.value.isConnected) return true
      busyTextNodes.delete(s.value)
    }
    return false
  }

  function isBusy() {
    for (var i = 0; i < BUSY_SELECTORS.length; i++) {
      if (document.querySelector(BUSY_SELECTORS[i]) !== null) return true
    }
    return hasBusyText()
  }

  function rescan() {
    busyTextNodes.clear()
    if (document.body) scanSubtree(document.body)
  }

  function report(now) {
    if (window.shell && typeof window.shell.setBusy === 'function') window.shell.setBusy(now)
  }

  rescan()
  var busy = isBusy()
  report(busy)

  // “任务完成”通知默认关闭：壳靠 DOM 猜任务状态不可靠，此前在真机上反复误弹。
  // 由主进程按配置注入 window.__DSH_NOTIFY_ON_COMPLETE__ 才开启；即便开启也加
  // 严格防抖 + 节流，避免流式输出的帧间抖动造成连续通知。
  var notifyEnabled = window.__DSH_NOTIFY_ON_COMPLETE__ === true
  var completeTimer = null
  var lastNotifyAt = 0
  var NOTIFY_MIN_GAP_MS = 60000
  var COMPLETE_DEBOUNCE_MS = 2500
  var transitioned = false

  function fireCompleted() {
    if (!notifyEnabled) return
    var t = Date.now()
    if (t - lastNotifyAt < NOTIFY_MIN_GAP_MS) return
    lastNotifyAt = t
    if (window.shell && typeof window.shell.notify === 'function') {
      window.shell.notify('DeepSeek Harness', '智能体已完成当前任务。')
    }
  }

  function onChange() {
    var now = isBusy()
    if (now === busy) return
    busy = now
    report(now) // 托盘 tooltip 仍实时反映忙/闲
    if (!now) {
      transitioned = true
      // 只有持续空闲 COMPLETE_DEBOUNCE_MS 才算完成：流式 chunk 之间会短暂空闲，
      // 立刻通知会把每个 chunk 都当成一次“完成”。
      clearTimeout(completeTimer)
      completeTimer = setTimeout(function () {
        if (!busy) fireCompleted()
      }, COMPLETE_DEBOUNCE_MS)
    } else {
      // 又忙起来了：取消这次待触发的“完成”，说明上一个 chunk 没结束。
      clearTimeout(completeTimer)
    }
  }

  // 平台登录链接：账号插件把 authorizeUrl 渲染成设置页里的 <a href="https://…deepseek.com/…/authorize…">。
  // 桌面壳要在系统浏览器里打开它（内核 desktop 分支不自己 window.open）。
  // 只在“新增子树”里查链接（增量），不额外整页扫描；成功交给主进程后按 href 去重。
  var openedLogins = Object.create(null)
  function scanLoginLinks(root) {
    if (!window.shell || typeof window.shell.openPlatformLogin !== 'function') return
    if (root.nodeType === 1 && root.tagName === 'A' && root.href) {
      tryOpenLogin(root.href)
      return
    }
    if (root.nodeType !== 1 && root.nodeType !== 11) return
    var links = root.querySelectorAll ? root.querySelectorAll('a[href]') : []
    for (var i = 0; i < links.length; i++) tryOpenLogin(links[i].href)
  }
  function tryOpenLogin(href) {
    var h = String(href)
    if (h.indexOf('deepseek.com') === -1 || h.indexOf('/authorize') === -1) return
    if (openedLogins[h]) return
    openedLogins[h] = true
    window.shell.openPlatformLogin(h)
  }

  var observer = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i]
      if (r.type === 'childList') {
        for (var a = 0; a < r.addedNodes.length; a++) {
          scanSubtree(r.addedNodes[a])
          scanLoginLinks(r.addedNodes[a])
        }
      } else if (r.type === 'characterData') {
        recheck(r.target)
      }
    }
    onChange()
  })
  if (document.body) {
    observer.observe(document.body, {
      childList: true, subtree: true, characterData: true, attributes: true,
      // 去掉 class：它每秒变化十几次且与忙碌判定无关（release v0.2.24 实测）。
      attributeFilter: ['aria-busy', 'data-state', 'data-loading']
    })
  }

  // 兜底：observer attach 之前发生的变更不漏掉。
  var attempts = 0
  var initial = setInterval(function () {
    attempts++
    rescan()
    onChange()
    if (attempts >= 5) clearInterval(initial)
  }, 1000)

  window.__dshShellIsBusy = function () { return busy }
  window.__dshShellTransitioned = function () { return transitioned }
})()`
