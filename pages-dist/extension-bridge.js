(function () {
  if (typeof window === 'undefined' || window.__ANGE_PANEL_EXT_BRIDGE__) {
    return
  }
  window.__ANGE_PANEL_EXT_BRIDGE__ = true

  var CHANNEL = 'ange-panel-extension-bridge'
  var VERSION = 1
  var AUTH_KEY = 'AUTH_TOKEN'
  var APP_SETTING_KEY = 'appSetting'
  var PANEL_STORAGE_KEY = 'panelStorage'
  var lastToken = null
  var lastSettingsSig = ''
  var toastedPairKey = ''

  function readAuthSession() {
    try {
      var raw = window.localStorage.getItem(AUTH_KEY)
      if (!raw) {
        return null
      }
      var parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') {
        return null
      }
      if (parsed.expire !== null && typeof parsed.expire === 'number' && parsed.expire < Date.now()) {
        return null
      }
      var data = parsed.data
      if (!data || typeof data.token !== 'string' || !data.token.trim()) {
        return null
      }
      var userInfo = data.userInfo && typeof data.userInfo === 'object' ? data.userInfo : null
      return {
        token: data.token.trim(),
        username: userInfo && (userInfo.name || userInfo.username) ? String(userInfo.name || userInfo.username) : '',
      }
    }
    catch (_) {
      return null
    }
  }

  function normalizePanelTheme(raw) {
    if (raw === 'light' || raw === 'dark') {
      return raw
    }
    return 'system'
  }

  function normalizePanelLang(raw) {
    if (raw === 'zh-CN' || raw === 'zh-TW' || raw === 'en-US') {
      return raw
    }
    return 'system'
  }

  function sanitizeExtensionSlogan(raw) {
    if (typeof raw !== 'string' || !raw) {
      return ''
    }
    var cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]+/g, '').trim()
    if (!cleaned) {
      return ''
    }
    var chars = Array.from(cleaned)
    if (chars.length > 40) {
      return chars.slice(0, 40).join('').trim()
    }
    return cleaned
  }

  function readAppSetting() {
    try {
      var raw = window.localStorage.getItem(APP_SETTING_KEY)
      if (!raw) {
        return { theme: 'system', language: 'system', extensionSlogan: '' }
      }
      var parsed = JSON.parse(raw)
      var data = parsed && typeof parsed === 'object' && parsed.data && typeof parsed.data === 'object'
        ? parsed.data
        : parsed
      return {
        theme: normalizePanelTheme(data && data.theme),
        language: normalizePanelLang(data && data.language),
        extensionSlogan: sanitizeExtensionSlogan(data && data.extensionSlogan),
      }
    }
    catch (_) {
      return { theme: 'system', language: 'system', extensionSlogan: '' }
    }
  }

  function readPanelRadius() {
    try {
      var raw = window.localStorage.getItem(PANEL_STORAGE_KEY)
      if (!raw) {
        return {}
      }
      var parsed = JSON.parse(raw)
      var cfg = parsed && typeof parsed === 'object' && parsed.data && parsed.data.panelConfig
        ? parsed.data.panelConfig
        : (parsed && parsed.panelConfig)
      if (!cfg || typeof cfg !== 'object') {
        return {}
      }
      var out = {}
      if (typeof cfg.globalRadiusEnabled === 'boolean') {
        out.globalRadiusEnabled = cfg.globalRadiusEnabled
      }
      if (typeof cfg.globalRadiusPx === 'number' && isFinite(cfg.globalRadiusPx)) {
        out.globalRadiusPx = Math.max(0, Math.min(30, Math.round(cfg.globalRadiusPx)))
      }
      return out
    }
    catch (_) {
      return {}
    }
  }

  function detectLang() {
    var app = readAppSetting()
    if (app.language !== 'system') {
      return app.language
    }
    try {
      var htmlLang = (document.documentElement.getAttribute('lang') || '').trim()
      if (htmlLang) {
        return htmlLang
      }
    }
    catch (_) {}
    return navigator.language || 'zh-CN'
  }

  function detectDark() {
    var app = readAppSetting()
    if (app.theme === 'dark') {
      return true
    }
    if (app.theme === 'light') {
      return false
    }
    try {
      if (document.documentElement.classList.contains('dark')) {
        return true
      }
      return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    }
    catch (_) {
      return false
    }
  }

  function renderDomToast(message, actionText, onAction) {
    try {
      var old = document.getElementById('ange-ext-bridge-toast')
      if (old && old.parentNode) {
        old.parentNode.removeChild(old)
      }
      var isDark = detectDark()
      var hasSolidBackdrop = Boolean(document.querySelector('.n-modal-mask, .sp-login-page'))
      var bgDefault = isDark
        ? 'var(--sp-control-bg,rgba(30,37,48,0.82))'
        : 'var(--sp-control-bg,rgba(255,255,255,0.82))'
      var bgHover = isDark
        ? 'var(--sp-control-bg-hover,rgba(30,37,48,0.92))'
        : 'var(--sp-control-bg-hover,rgba(255,255,255,0.92))'
      var fgColor = hasSolidBackdrop
        ? (isDark ? 'var(--sp-ink,#F3F6FA)' : 'var(--sp-ink,#111827)')
        : (isDark ? 'var(--sp-control-ink,#F3F6FA)' : 'var(--sp-control-ink,#111827)')
      var borderColor = hasSolidBackdrop
        ? (isDark ? 'var(--sp-border,rgba(255,255,255,0.14))' : 'var(--sp-border,#D5DCE6)')
        : (isDark ? 'var(--sp-control-border,rgba(255,255,255,0.14))' : 'var(--sp-control-border,rgba(17,24,39,0.10))')

      var el = document.createElement('div')
      el.id = 'ange-ext-bridge-toast'
      el.setAttribute('role', 'status')
      el.style.cssText = [
        'position:fixed',
        'top:12px',
        'left:50%',
        'z-index:2147483640',
        'display:inline-flex',
        'align-items:center',
        'gap:10px',
        'max-width:calc(100vw - 32px)',
        'padding:10px 16px',
        'box-sizing:border-box',
        'border-radius:var(--sp-ui-radius-sm,13px)',
        'font-family:var(--sp-font-sans,Geist,-apple-system,PingFang SC,Noto Sans SC,sans-serif)',
        'font-size:14px',
        'line-height:1.45',
        'backdrop-filter:var(--sp-floating-blur,blur(14px))',
        '-webkit-backdrop-filter:var(--sp-floating-blur,blur(14px))',
        'box-shadow:var(--sp-shadow-md,0 3px 6px -4px rgba(0,0,0,0.12),0 6px 16px 0 rgba(0,0,0,0.08),0 9px 28px 8px rgba(0,0,0,0.05))',
        'transition:opacity 180ms cubic-bezier(0.16,1,0.3,1),transform 180ms cubic-bezier(0.16,1,0.3,1),background-color 160ms ease',
        'opacity:0',
        'transform:translate(-50%,-8px)',
        'background-color:' + bgDefault,
        'color:' + fgColor,
        'border:1px solid ' + borderColor,
      ].join(';')

      var iconWrap = document.createElement('span')
      iconWrap.setAttribute('aria-hidden', 'true')
      iconWrap.style.cssText = [
        'width:18px',
        'height:18px',
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'flex-shrink:0',
        isDark ? 'color:#63E2B7' : 'color:#18A058',
      ].join(';')
      var svgNS = 'http://www.w3.org/2000/svg'
      var svg = document.createElementNS(svgNS, 'svg')
      svg.setAttribute('viewBox', '0 0 24 24')
      svg.setAttribute('width', '18')
      svg.setAttribute('height', '18')
      svg.setAttribute('fill', 'currentColor')
      var path = document.createElementNS(svgNS, 'path')
      path.setAttribute('d', 'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm4.3 7.61-4.57 6a1 1 0 0 1-.79.39h-.02a1 1 0 0 1-.79-.42l-2.44-3.38a1 1 0 1 1 1.62-1.18l1.66 2.3 3.77-4.95a1 1 0 0 1 1.56 1.24z')
      svg.appendChild(path)
      iconWrap.appendChild(svg)
      el.appendChild(iconWrap)

      var text = document.createElement('span')
      text.textContent = message
      el.appendChild(text)

      var dismissTimer = null
      var removeToast = function () {
        if (dismissTimer) {
          window.clearTimeout(dismissTimer)
          dismissTimer = null
        }
        el.style.opacity = '0'
        el.style.transform = 'translate(-50%,-8px)'
        window.setTimeout(function () {
          if (el.parentNode) {
            el.parentNode.removeChild(el)
          }
        }, 200)
      }

      if (actionText && typeof onAction === 'function') {
        var btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = actionText
        btn.style.cssText = [
          'margin-left:4px',
          'padding:4px 10px',
          'border-radius:var(--sp-ui-radius-xs,8px)',
          'border:none',
          'cursor:pointer',
          'font-size:12.5px',
          'font-weight:500',
          'flex-shrink:0',
          isDark
            ? 'background:var(--sp-accent-tint,rgba(45,212,191,0.15));color:var(--sp-accent,#2DD4BF)'
            : 'background:var(--sp-accent-tint,rgba(15,118,110,0.10));color:var(--sp-accent,#0F766E)',
        ].join(';')
        btn.addEventListener('click', function () {
          onAction()
          if (el.parentNode) {
            el.parentNode.removeChild(el)
          }
        })
        el.appendChild(btn)
      }

      var duration = actionText ? 5000 : 3200
      var scheduleDismiss = function () {
        if (dismissTimer) {
          window.clearTimeout(dismissTimer)
        }
        dismissTimer = window.setTimeout(removeToast, duration)
      }

      el.addEventListener('mouseenter', function () {
        el.style.backgroundColor = bgHover
        if (dismissTimer) {
          window.clearTimeout(dismissTimer)
          dismissTimer = null
        }
      })
      el.addEventListener('mouseleave', function () {
        el.style.backgroundColor = bgDefault
        scheduleDismiss()
      })

      document.body.appendChild(el)
      window.requestAnimationFrame(function () {
        el.style.opacity = '1'
        el.style.transform = 'translate(-50%,0)'
      })
      scheduleDismiss()
    }
    catch (_) {}
  }

  function showToast(message, actionText, onAction) {
    if (!actionText) {
      if (window.$message && typeof window.$message.success === 'function') {
        try {
          window.$message.success(message, { duration: 3200 })
          return
        }
        catch (_) {}
      }
      var attempts = 0
      var waitForNaive = function () {
        if (window.$message && typeof window.$message.success === 'function') {
          try {
            window.$message.success(message, { duration: 3200 })
            return
          }
          catch (_) {}
        }
        attempts += 1
        if (attempts < 10) {
          window.setTimeout(waitForNaive, 60)
        }
        else {
          renderDomToast(message)
        }
      }
      window.setTimeout(waitForNaive, 60)
      return
    }
    renderDomToast(message, actionText, onAction)
  }

  function postToExtension(payload) {
    try {
      window.postMessage(
        Object.assign({ channel: CHANNEL, v: VERSION, origin: window.location.origin }, payload),
        window.location.origin
      )
    }
    catch (_) {}
  }

  function buildSettingsSig(app, radius) {
    return [
      app.theme,
      app.language,
      typeof radius.globalRadiusEnabled === 'boolean' ? String(radius.globalRadiusEnabled) : '',
      typeof radius.globalRadiusPx === 'number' ? String(radius.globalRadiusPx) : '',
      typeof app.extensionSlogan === 'string' ? app.extensionSlogan : '',
    ].join('|')
  }

  function syncSettings(force) {
    var app = readAppSetting()
    var radius = readPanelRadius()
    var sig = buildSettingsSig(app, radius)
    if (!force && sig === lastSettingsSig) {
      return
    }
    lastSettingsSig = sig
    postToExtension({
      type: 'ANGE_PANEL_SETTINGS',
      theme: app.theme,
      language: app.language,
      globalRadiusEnabled: radius.globalRadiusEnabled,
      globalRadiusPx: radius.globalRadiusPx,
      extensionSlogan: app.extensionSlogan,
    })
  }

  function syncSession(forceAnnounce) {
    var session = readAuthSession()
    var app = readAppSetting()
    var radius = readPanelRadius()
    if (session && session.token) {
      if (forceAnnounce || session.token !== lastToken) {
        lastToken = session.token
        lastSettingsSig = buildSettingsSig(app, radius)
        postToExtension({
          type: 'ANGE_PANEL_SESSION',
          token: session.token,
          username: session.username,
          language: app.language,
          theme: app.theme,
          globalRadiusEnabled: radius.globalRadiusEnabled,
          globalRadiusPx: radius.globalRadiusPx,
          extensionSlogan: app.extensionSlogan,
        })
      }
      return
    }
    if (lastToken !== null) {
      lastToken = null
      postToExtension({ type: 'ANGE_PANEL_LOGOUT' })
    }
  }

  try {
    var origSet = Storage.prototype.setItem
    var origRemove = Storage.prototype.removeItem
    var origClear = Storage.prototype.clear

    Storage.prototype.setItem = function (k, v) {
      origSet.apply(this, arguments)
      if (this === window.localStorage) {
        if (k === AUTH_KEY) {
          window.setTimeout(function () { syncSession(false) }, 30)
        }
        else if (k === APP_SETTING_KEY || k === PANEL_STORAGE_KEY) {
          window.setTimeout(function () { syncSettings(false) }, 30)
        }
      }
    }
    Storage.prototype.removeItem = function (k) {
      origRemove.apply(this, arguments)
      if (this === window.localStorage) {
        if (k === AUTH_KEY) {
          window.setTimeout(function () { syncSession(false) }, 30)
        }
        else if (k === APP_SETTING_KEY || k === PANEL_STORAGE_KEY) {
          window.setTimeout(function () { syncSettings(false) }, 30)
        }
      }
    }
    Storage.prototype.clear = function () {
      origClear.apply(this, arguments)
      if (this === window.localStorage) {
        window.setTimeout(function () {
          syncSession(false)
          syncSettings(false)
        }, 30)
      }
    }
  }
  catch (_) {}

  window.addEventListener('storage', function (e) {
    if (!e || e.key === null || e.key === AUTH_KEY) {
      syncSession(false)
    }
    if (!e || e.key === null || e.key === APP_SETTING_KEY || e.key === PANEL_STORAGE_KEY) {
      syncSettings(false)
    }
  })

  window.addEventListener('message', function (event) {
    if (!event || event.source !== window || event.origin !== window.location.origin) {
      return
    }
    var msg = event.data
    if (!msg || typeof msg !== 'object' || msg.channel !== CHANNEL) {
      return
    }
    if (msg.type === 'ANGE_EXT_PROBE') {
      syncSession(true)
      syncSettings(true)
      return
    }
    if (msg.type === 'ANGE_EXT_CONNECTED') {
      var pairKey = window.location.origin + '|' + (lastToken || '')
      if ((msg.isNewConnection || msg.switched) && toastedPairKey !== pairKey) {
        toastedPairKey = pairKey
        var lang = detectLang().toLowerCase()
        var isEn = lang.indexOf('en') === 0
        var isTw = lang.indexOf('zh-tw') === 0 || lang.indexOf('zh-hk') === 0 || lang.indexOf('zh-hant') === 0
        var text = msg.switched
          ? (isEn ? 'Browser extension switched to this panel' : (isTw ? '瀏覽器擴充功能已切換連線至目前面板' : '浏览器扩展已切换连接至当前面板'))
          : (isEn ? 'Browser extension connected automatically' : (isTw ? '已自動連線瀏覽器擴充功能' : '已自动连接浏览器扩展'))
        showToast(text)
      }
      return
    }
    if (msg.type === 'ANGE_EXT_DATA_UPDATED') {
      try {
        window.dispatchEvent(new CustomEvent('ange-panel:extension-sync', { detail: msg }))
      }
      catch (_) {}
      var isLoginPage = (window.location.hash || '').indexOf('/login') !== -1
      if (isLoginPage) {
        return
      }
      var hasOpenModal = Boolean(document.querySelector('.n-modal-mask, .n-dialog, [role="dialog"]'))
      if (document.hidden && !hasOpenModal) {
        var onVisible = function () {
          if (!document.hidden) {
            document.removeEventListener('visibilitychange', onVisible)
            if (!document.querySelector('.n-modal-mask, .n-dialog, [role="dialog"]')) {
              window.location.reload()
            }
          }
        }
        document.addEventListener('visibilitychange', onVisible)
        return
      }
      var l = detectLang().toLowerCase()
      var isEnSync = l.indexOf('en') === 0
      var isTwSync = l.indexOf('zh-tw') === 0 || l.indexOf('zh-hk') === 0 || l.indexOf('zh-hant') === 0
      var msgText = isEnSync ? 'New bookmarks synced from extension' : (isTwSync ? '瀏覽器擴充功能已同步新內容' : '浏览器扩展已同步新内容')
      var btnText = isEnSync ? 'Refresh' : (isTwSync ? '重新整理查看' : '刷新查看')
      showToast(msgText, btnText, function () {
        window.location.reload()
      })
    }
  })

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      syncSession(true)
      syncSettings(true)
    })
  }
  else {
    syncSession(true)
    syncSettings(true)
  }
})()
