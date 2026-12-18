/**
 * Client half of Altria prompt deck.
 *
 * One right-hand tab, the deck. It renders the deck's own data directory and
 * nothing else — every row comes from GET /api/altria-prompt-deck/list, which
 * reads <dataDir>/skills. No global skills directory is touched, so this list
 * is this plugin's own list, not the host's catalogue.
 *
 * Plain React, no iframe: the host's theme variables are used directly, so the
 * pane follows light/dark and any skin without a bridge.
 *
 * A click on a skill does two things, in this order: ask the host whether that
 * skill's body is still readable (GET /check), then put the slash command
 * "/skill-name" into the one composer the conversation shows. Checking first is
 * what keeps a click from pasting a command that would load nothing.
 *
 * The tab itself is split in two pages: 技能 is that list, 设置 is the settings
 * page — the absolute data/skills paths (copyable, and openable in the system
 * file manager through the host's native open), a 重新扫描 that is just another
 * GET /list, and 恢复出厂模板 (POST /restore) — which only fills gaps, so an
 * edited or hand-made skill always survives it. The very same settings page is
 * also registered at the host's own `settings.plugins.tab`, so it shows up in
 * DSH's 设置 → 插件 area as well as inside this tab.
 */

window.__ModuleLoader__.load({
  id: '@local/altria-prompt-deck',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Component, useCallback, useEffect, useRef, useState } = React

    const KIND = 'altria-prompt-deck'
    const TAB_ID = 'altria-prompt-deck:tab'
    const TITLE = '技能台'
    const LIST_API = '/api/altria-prompt-deck/list'
    const PANEL_API = '/api/altria-prompt-deck/panel'
    /** Read-only pre-check: does this skill's body exist, and what do we insert? */
    const CHECK_API = '/api/altria-prompt-deck/check'
    const DETAIL_API = '/api/altria-prompt-deck/detail'
    /**
     * The one write route: switch a skill off or back on. It rewrites the hidden
     * list in state.json and nothing else — the skill's folder and its bytes are
     * left alone, which is the whole point of "关掉" rather than "删掉".
     */
    const HIDDEN_API = '/api/altria-prompt-deck/hidden'
    /**
     * Refill the factory templates. It only ever fills a gap — a deleted bundled
     * skill comes back, an edited one and a hand-made one are left untouched.
     */
    const RESTORE_API = '/api/altria-prompt-deck/restore'
    /** The settings page's slot id and label, shared by the registration below. */
    const SETTINGS_ID = 'altria-prompt-deck:settings'
    const SETTINGS_TITLE = '技能台'

    /** True when the OS asks for less motion: every transition below honours it. */
    function reduceMotion() {
      try {
        return typeof window !== 'undefined'
          && typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      } catch {
        return false
      }
    }

    /** One inline transition, or none at all when motion is reduced. */
    function motion(value) {
      return reduceMotion() ? 'none' : value
    }

    /** Origin mark to the words a person reads — the badge's three states. */
    const ORIGIN_TEXT = { bundled: '出厂', edited: '出厂·已改', custom: '自定义' }
    /** What each mark means, on hover: the chip alone is too narrow to explain. */
    const ORIGIN_TITLE = {
      bundled: '插件自带模板播种进来的，内容没动过',
      edited: '出厂模板，内容被你改过',
      custom: '自己放进数据目录的',
    }

    /** Codes whose message is guidance, not a fault: shown in the warn tone. */
    const SOFT_CODES = { 'skills-dir-missing': true, 'no-skills-dir': true }

    /* ---------------------------------------------------------- composer */

    /**
     * The composer handle. `inputActions` is a slot prop, never a ctx service,
     * so it arrives through the hidden registration in the composer's left slot
     * (the bridge at the bottom of apply()). One conversation is visible at a
     * time, so one handle is enough — it is replaced on every mount.
     */
    const composer = { actions: null, sessionId: '' }

    /**
     * A directive already validated, waiting for its conversation's composer to
     * appear. Kept, not dropped: the pane may be clicked before the composer
     * mounts, and the bridge flushes this the moment the right session is up.
     */
    let pendingInsert = null

    /** `setDraft` first (the verified affordance), `insertText` as a fallback. */
    function insertIntoComposer(text) {
      const actions = composer.actions
      if (!actions) return ''
      if (typeof actions.setDraft === 'function') {
        try {
          actions.setDraft(text)
          return 'setDraft'
        } catch (error) {
          console.warn('[altria-prompt-deck] setDraft 失败', error)
        }
      }
      if (typeof actions.insertText === 'function') {
        try {
          actions.insertText(text)
          return 'insertText'
        } catch (error) {
          console.warn('[altria-prompt-deck] insertText 失败', error)
        }
      }
      return ''
    }

    /** Deliver what was held back — to the conversation it was meant for. */
    function flushPendingInsert() {
      if (!pendingInsert || !composer.actions) return
      const wanted = String(pendingInsert.sessionId || '')
      const current = String(composer.sessionId || '')
      // Both known and different: the user is in another conversation. Hold it.
      if (wanted && current && wanted !== current) return
      const via = insertIntoComposer(pendingInsert.text)
      if (!via) return
      console.info('[altria-prompt-deck] 输入框就绪，补插 ' + pendingInsert.text.trim() + '（' + via + '）')
      pendingInsert = null
    }

    /* --------------------------------------------------------------- fetch */

    /**
     * One round trip to the host. Transport faults throw; the payload decides the
     * rest. A body is sent only when one is given, so the read routes keep sending
     * exactly the GET they always did.
     */
    async function requestJson(url, body) {
      const init = {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined
          ? { accept: 'application/json' }
          : { accept: 'application/json', 'content-type': 'application/json' },
        cache: 'no-store',
      }
      if (body !== undefined) init.body = JSON.stringify(body)
      let response
      try {
        response = await window.fetch(url, init)
      } catch (error) {
        throw new Error('连不上宿主接口（' + String((error && error.message) || error) + '），检查 DSH 是否还在运行')
      }
      const text = await response.text()
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        throw new Error('接口回的不是 JSON（HTTP ' + response.status + '）')
      }
      if (!payload || typeof payload !== 'object') {
        throw new Error('接口回的内容看不懂（HTTP ' + response.status + '）')
      }
      return { payload, status: response.status }
    }

    /** GET /list — a payload-level failure is turned into a thrown, readable message. */
    async function fetchList() {
      const { payload, status } = await requestJson(LIST_API, undefined)
      if (payload.ok === false) {
        const detail = payload.error && payload.error.message ? payload.error.message : 'HTTP ' + status
        throw new Error(detail)
      }
      return payload
    }

    /**
     * GET /check?name=… — `ok:false` is a valid answer here ("正文读不到"),
     * so it is returned rather than thrown: the pane draws it as a notice.
     */
    /**
     * GET /detail — the SKILL.md body for the sheet. A failure is thrown: the
     * sheet shows the message rather than pretending an empty document.
     */
    async function fetchDetail(name) {
      const { payload, status } = await requestJson(DETAIL_API + '?name=' + encodeURIComponent(name), undefined)
      if (payload.ok !== true) {
        const message = payload.error && payload.error.message
          ? payload.error.message
          : '详情接口回了看不懂的结果（HTTP ' + status + '）'
        throw new Error(message)
      }
      return payload
    }

    async function fetchCheck(name) {
      const { payload, status } = await requestJson(CHECK_API + '?name=' + encodeURIComponent(name), undefined)
      if (typeof payload.ok !== 'boolean') {
        throw new Error('校验接口回了看不懂的结果（HTTP ' + status + '）')
      }
      return payload
    }

    /**
     * POST /hidden — a refusal is thrown, never folded into a success: this is a
     * write, and a write that did not happen must not look like one that did.
     */
    async function postHidden(name, hidden) {
      const { payload, status } = await requestJson(HIDDEN_API, { name, hidden })
      if (payload.ok !== true) {
        const detail = payload.error && payload.error.message
          ? payload.error.message
          : '宿主没有接受这次开关（HTTP ' + status + '）'
        throw new Error(detail)
      }
      return payload
    }

    /**
     * POST /panel — groups and notes. Display state only: a refusal leaves the
     * list arranged as it was, and says so rather than pretending it saved.
     */
    async function postPanel(panel) {
      const { payload, status } = await requestJson(PANEL_API, {
        groups: (panel && panel.groups) || [],
        skills: (panel && panel.skills) || {},
      })
      if (payload.ok !== true) {
        const detail = payload.error && payload.error.message
          ? payload.error.message
          : '宿主没有接受这次分组改动（HTTP ' + status + '）'
        throw new Error(detail)
      }
      return payload
    }

    /**
     * POST /restore — a refusal is thrown for the same reason the hidden switch
     * throws: this writes files, and a write that did not happen must not read
     * like one that did. The host's own seed result rides back verbatim.
     */
    async function postRestore() {
      const { payload, status } = await requestJson(RESTORE_API, {})
      // ok:false with a seed result is a *partial* restore — some template could
      // not be copied, and those names are the receipt. Throwing it away would
      // leave the page saying only "没成功" while the host knows exactly which
      // skill failed. Only a reply with no seed shape at all is a refusal.
      const shaped = payload
        && (Array.isArray(payload.seeded) || Array.isArray(payload.skipped) || Array.isArray(payload.failed))
      if (!shaped) {
        const detail = payload && payload.error && payload.error.message
          ? payload.error.message
          : '宿主没有执行恢复出厂（HTTP ' + status + '）'
        throw new Error(detail)
      }
      return payload
    }

    /**
     * The host's native "open this path on the desktop" gesture.
     *
     * There is no shell exec anywhere in this plugin: the opener is the host's
     * own capability, reached the same way its file cards reach it —
     * `remote.session.openWorkspacePath({ path })`. No `action` is sent on
     * purpose: `reveal` would select the folder *inside its parent* in Explorer,
     * while the plain open hands the directory to the OS default handler, which
     * for a directory is the file manager opened on that directory — the thing
     * the button promises. The handle is parked here by the inject at the bottom
     * of apply(); it stays null when this deployment has no such remote or no
     * desktop, and a click then says so instead of pretending something opened.
     */
    const desktop = { open: null }

    /** Open one deck-owned directory through the deck's own host route. */
    async function openViaDeckRoute(path) {
      const { payload } = await requestJson('/api/altria-prompt-deck/open-dir', { path })
      return payload
    }

    /** 'opened' | 'no-handle' | 'no-path' | 'refused' | 'failed' — never a bare boolean. */
    async function openInFileManager(path) {
      const target = String(path || '')
      if (!target) return { ok: false, reason: 'no-path' }
      // 首选：deck 自己的宿主路由（explorer 直开，不依赖客户端 remote 注入链）。
      try {
        const result = await openViaDeckRoute(target)
        if (result && result.ok === true) return { ok: true, reason: 'opened' }
        // 路由明确拒绝（403/404）时不走 remote 兜底，直接把原因亮出来。
        const detail = result && result.error && result.error.message ? result.error.message : '宿主路由拒绝'
        return { ok: false, reason: 'refused', message: detail }
      } catch (routeError) {
        // 路由不可达（老版本宿主半边没这条路由）：退回 remote desktopFiles。
        if (desktop.open) {
          try {
            const result = await desktop.open(target)
            if (result && result.ok === true) return { ok: true, reason: 'opened' }
            return { ok: false, reason: 'refused', message: String(routeError && routeError.message || '') }
          } catch (error) {
            return { ok: false, reason: 'failed', message: String((error && error.message) || error) }
          }
        }
        return { ok: false, reason: 'no-handle', message: String(routeError && routeError.message || '') }
      }
    }

    /**
     * Open one directory and hand back the single notice line to show for it —
     * the receipt both the settings page and a deck row's 打开目录 draw.
     *
     * A deployment with no opener, or one that refuses, is not a failure to hide:
     * the path is copied and the notice says so, which is the only honest answer
     * when nothing opened. A success is never claimed without one.
     */
    async function openDirectoryNote(path) {
      const value = String(path || '')
      const result = await openInFileManager(value)
      if (result.ok) return { tone: 'ok', message: '已在系统的文件管理器里打开这个目录' }
      if (result.reason === 'no-path') {
        return { tone: 'warn', message: '这个技能没有目录可打开：宿主没报出它的路径' }
      }
      if (result.reason === 'no-handle' || result.reason === 'refused') {
        const copied = await copyText(value)
        return {
          tone: 'warn',
          message: '打开目录失败：' + String(result.message || '宿主没答应这次请求') + '，路径' + (copied ? '已复制' : '可选中复制'),
        }
      }
      return { tone: 'error', message: '打开目录失败：' + String(result.message || '宿主拒绝了这次调用') }
    }

    /** The directory a skill entry points at, or '' when the host did not say. */
    function skillDirectory(skill) {
      if (!skill || typeof skill !== 'object') return ''
      if (skill.locator && typeof skill.locator.directory === 'string') return skill.locator.directory
      if (typeof skill.directory === 'string') return skill.directory
      return ''
    }

    /** The SKILL.md inside that directory, or '' when there is no directory. */
    function skillManifest(skill) {
      const dir = skillDirectory(skill)
      if (!dir) return ''
      // Windows hosts report backslashes; keep whichever the host used.
      const sep = dir.indexOf('\\') >= 0 ? '\\' : '/'
      return dir.replace(/[\\/]+$/, '') + sep + 'SKILL.md'
    }


    /**
     * Put a path on the clipboard. The async clipboard is tried first; the
     * textarea fallback covers a deployment whose document is not focused or
     * whose clipboard permission was not granted.
     */
    async function copyText(text) {
      const value = String(text || '')
      if (value.length === 0) return false
      try {
        if (typeof navigator !== 'undefined'
          && navigator.clipboard
          && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch {
        /* fall through to the textarea */
      }
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const done = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
        document.body.removeChild(area)
        return Boolean(done)
      } catch {
        return false
      }
    }

    /* ------------------------------------------------------------ tokens */

    // Apple's ladder, scaled for a narrow panel: one blue accent, hairline
    // borders, negative tracking on every readable size, no decorative
    // shadows (the system keeps exactly one, for product imagery — this pane
    // has no imagery, so it has none).
    //
    //   12  fine-print  — chips, kickers, mono
    //   14  caption     — descriptions, secondary copy, buttons
    //   17  body        — row names, card titles (DESIGN.md runs body at 17)
    //   21  tagline     — pane title
    const T = {
      font: 'var(--dsw-font-family, inherit)',
      mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      // The pane is ~480px wide and the list runs to 87 rows, so the ladder is
      // Apple's own pulled down one notch: 11 / 12.5 / 14 / 16 instead of
      // 12 / 14 / 17 / 21. Same four steps, same names, tighter.
      size: { xs: 11, sm: 12.5, md: 14, lg: 16 },
      weight: { body: 400, strong: 600 },
      // Negative tracking shrinks with the type: -0.08 → -0.24px, never the
      // display values, which would close up 11px text.
      tracking: { xs: '-0.08px', sm: '-0.15px', md: '-0.24px' },
      leading: { tight: 1.3, body: 1.45, loose: 1.55 },
      // 3 / 6 / 8 / 12 / 17 — one step down from the 4/8/12/17/24 ladder.
      gap: { xxs: 3, xs: 6, sm: 8, md: 12, lg: 17 },
      radius: { xs: 5, sm: 8, md: 11, lg: 18, pill: 9999 },
      c: {
        canvas: 'var(--dsw-alias-bg-layer-1, transparent)',
        surface: 'var(--dsw-alias-bg-layer-2, transparent)',
        raised: 'var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2, transparent))',
        hairline: 'var(--dsw-alias-border-l1)',
        hairlineStrong: 'var(--dsw-alias-border-l2)',
        ink: 'var(--dsw-alias-label-primary)',
        body: 'var(--dsw-alias-label-secondary)',
        mute: 'var(--dsw-alias-label-tertiary)',
        caption: 'var(--dsw-alias-label-caption)',
        accent: 'var(--dsw-alias-brand-primary)',
      },
      hair: '1px solid var(--dsw-alias-border-l1)',
      hairStrong: '1px solid var(--dsw-alias-border-l2)',
      // The system-wide press: every control shrinks 5%.
      press: 'scale(0.95)',
      ease: 'transform 120ms ease, background-color 120ms ease, border-color 120ms ease, color 120ms ease',
    }

    /* --------------------------------------------------------------- atoms */

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        fontFamily: T.font,
        fontSize: T.size.sm,
        lineHeight: T.leading.body,
        letterSpacing: T.tracking.sm,
        color: T.c.ink,
        background: T.c.canvas,
      },
      header: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: T.gap.sm,
        padding: '6px 12px 10px',
        borderBottom: T.hair,
        flex: '0 0 auto',
      },
      headerText: { minWidth: 0, textAlign: 'left' },
      headerTitle: {
        fontFamily: T.font,
        fontSize: T.size.lg,
        fontWeight: T.weight.strong,
        lineHeight: T.leading.tight,
        letterSpacing: '0.231px',
        color: T.c.ink,
        margin: 0,
      },
      headerMeta: {
        marginTop: T.gap.xxs,
        fontSize: T.size.xs,
        letterSpacing: T.tracking.xs,
        color: T.c.body,
        fontVariantNumeric: 'tabular-nums',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      headerActions: {
        display: 'flex',
        alignItems: 'center',
        gap: T.gap.xxs,
        flex: '0 0 auto',
      },
      body: {
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        padding: '10px 12px 20px',
      },
      row: {
        display: 'flex',
        flexDirection: 'column',
        gap: T.gap.xxs,
        padding: '10px 0',
        borderBottom: T.hair,
      },
      /* the last row of a card keeps its ring/wash but drops the divider */
      rowLast: {
        display: 'flex',
        flexDirection: 'column',
        gap: T.gap.xxs,
        padding: '10px 0',
      },
      rowLine: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: T.gap.xs,
      },
      name: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: T.size.md,
        fontWeight: T.weight.strong,
        lineHeight: T.leading.tight,
        letterSpacing: T.tracking.md,
        color: T.c.ink,
      },
      desc: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: T.size.sm,
        lineHeight: T.leading.body,
        letterSpacing: T.tracking.sm,
        color: T.c.mute,
      },
      mono: {
        fontFamily: T.mono,
        fontSize: T.size.xs,
        lineHeight: T.leading.body,
        letterSpacing: T.tracking.xs,
        color: T.c.caption,
        wordBreak: 'break-all',
      },
      empty: {
        padding: '32px 12px',
        textAlign: 'center',
      },
      emptyTitle: {
        fontSize: T.size.md,
        fontWeight: T.weight.strong,
        lineHeight: T.leading.tight,
        letterSpacing: T.tracking.md,
        color: T.c.ink,
        marginBottom: T.gap.xs,
      },
      hint: {
        marginTop: T.gap.xs,
        fontSize: T.size.sm,
        lineHeight: T.leading.loose,
        letterSpacing: T.tracking.sm,
        color: T.c.mute,
        textAlign: 'center',
      },
      /* -------- each group is a utility card: 18px, hairline, rows inside --- */
      groupCard: {
        margin: '0 0 12px',
        border: T.hair,
        borderRadius: T.radius.lg,
        background: T.c.surface,
        overflow: 'hidden',
      },
      groupHead: {
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'center',
        gap: T.gap.xs,
        padding: '12px 12px 6px',
      },
      groupTitle: {
        fontSize: T.size.md,
        fontWeight: T.weight.strong,
        letterSpacing: '0',
        color: T.c.ink,
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      groupCount: {
        flex: '0 0 auto',
        fontSize: T.size.xs,
        letterSpacing: T.tracking.xs,
        color: T.c.caption,
        fontVariantNumeric: 'tabular-nums',
      },
      groupList: {
        margin: 0,
        // Bottom carries the same 12px the group head carries on top, so the
        // card closes evenly instead of pinching the last row against the edge.
        padding: '0 12px 10px',
      },

      /* -------- the two sub-pages of this tab: a segmented control, nothing more --- */
      deckTabs: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
      },
      segment: {
        display: 'flex',
        gap: 2,
        margin: '8px 12px 6px',
        padding: 2,
        borderRadius: T.radius.sm,
        background: T.c.surface,
        flex: '0 0 auto',
      },
      segmentItem: {
        flex: '1 1 0',
        height: 28,
        padding: 0,
        border: 'none',
        borderRadius: T.radius.xs,
        background: 'transparent',
        color: T.c.body,
        fontSize: T.size.xs,
        letterSpacing: T.tracking.xs,
        fontFamily: 'inherit',
        cursor: 'pointer',
        transition: T.ease,
      },
      segmentOn: {
        background: T.c.canvas,
        color: T.c.ink,
        fontWeight: T.weight.strong,
      },
      tabBody: {
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 auto',
        minHeight: 0,
      },
      rowAction: {
        flex: '0 0 auto',
        height: 32,
        padding: '0 15px',
        margin: 0,
        // Two button grammars, as the system defines them: the pill is the
        // action, the 8px rect is the utility.
        borderRadius: T.radius.sm,
        border: T.hairStrong,
        background: 'transparent',
        color: T.c.body,
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
        lineHeight: '30px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        transition: T.ease,
      },
      /* -------- settings page: a stack of cards, one concern per card -------- */
      settings: {
        display: 'flex',
        flexDirection: 'column',
        gap: T.gap.sm,
        height: '100%',
        minHeight: 0,
        overflowY: 'auto',
        padding: '12px 12px 20px',
        fontFamily: T.font,
        fontSize: T.size.sm,
        lineHeight: T.leading.body,
        letterSpacing: T.tracking.sm,
        color: T.c.ink,
      },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: T.gap.sm,
        padding: T.gap.md,
        borderRadius: T.radius.lg,
        border: T.hair,
        background: T.c.surface,
      },
      cardTitle: {
        fontSize: T.size.md,
        fontWeight: T.weight.strong,
        lineHeight: T.leading.tight,
        letterSpacing: T.tracking.md,
        color: T.c.ink,
      },
      cardHint: {
        fontSize: T.size.sm,
        lineHeight: T.leading.loose,
        letterSpacing: T.tracking.sm,
        color: T.c.mute,
      },
      pathRow: {
        display: 'flex',
        alignItems: 'center',
        gap: T.gap.xs,
      },
      pathText: {
        flex: '1 1 auto',
        minWidth: 0,
        padding: '8px 12px',
        borderRadius: T.radius.sm,
        border: '1px dashed var(--dsw-alias-border-l2)',
        background: T.c.canvas,
        fontFamily: T.mono,
        fontSize: T.size.xs,
        lineHeight: T.leading.body,
        letterSpacing: T.tracking.xs,
        color: T.c.body,
        wordBreak: 'break-all',
        userSelect: 'text',
      },
      rowBetween: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: T.gap.xs,
      },
      statLine: {
        fontSize: T.size.sm,
        lineHeight: T.leading.body,
        letterSpacing: T.tracking.sm,
        color: T.c.body,
      },
      nameList: {
        fontSize: T.size.sm,
        lineHeight: T.leading.loose,
        letterSpacing: T.tracking.sm,
        color: T.c.mute,
        wordBreak: 'break-all',
      },
      menu: {
        position: 'fixed',
        zIndex: 40,
        minWidth: 200,
        padding: T.gap.xxs,
        // No drop shadow anywhere in this system: the menu lifts by one
        // surface step and a stronger hairline, same as everything else.
        border: T.hairStrong,
        borderRadius: T.radius.lg,
        background: T.c.raised,
      },
      menuTitle: {
        padding: '8px 12px',
        fontSize: T.size.xs,
        fontWeight: T.weight.strong,
        letterSpacing: T.tracking.xs,
        textTransform: 'uppercase',
        color: T.c.caption,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      menuGroup: {
        display: 'flex',
        flexDirection: 'column',
      },
      menuEmpty: {
        padding: '8px 12px',
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
        color: T.c.caption,
      },
      menuItem: {
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '8px 12px',
        margin: 0,
        border: 'none',
        borderRadius: T.radius.sm,
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        transition: T.ease,
      },
      menuSep: {
        height: 1,
        margin: '4px 8px',
        background: T.c.hairline,
      },
      gm: {
        margin: '0 0 12px',
        padding: T.gap.sm,
        border: T.hair,
        borderRadius: T.radius.md,
        background: T.c.surface,
      },
      gmHead: {
        fontSize: T.size.xs,
        fontWeight: T.weight.strong,
        letterSpacing: T.tracking.xs,
        textTransform: 'uppercase',
        color: T.c.caption,
        marginBottom: T.gap.xs,
      },
      gmEmpty: {
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
        color: T.c.caption,
        marginBottom: T.gap.xs,
      },
      gmRow: {
        display: 'flex',
        alignItems: 'center',
        gap: T.gap.xs,
        marginBottom: T.gap.xs,
      },
      gmName: {
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
        color: T.c.body,
      },
      gmInput: {
        flex: '1 1 auto',
        minWidth: 0,
        padding: '8px 12px',
        border: T.hairStrong,
        borderRadius: T.radius.sm,
        background: T.c.canvas,
        color: 'inherit',
        font: 'inherit',
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
      },
      gmFoot: {
        display: 'flex',
        justifyContent: 'flex-end',
      },

      /* -------- second level: one skill's SKILL.md, read in place -------- */
      scrim: {
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: T.gap.md,
        background: 'rgba(0,0,0,.45)',
      },
      sheet: {
        display: 'flex',
        flexDirection: 'column',
        width: 'min(560px, 100%)',
        maxHeight: '82%',
        minHeight: 0,
        background: T.c.canvas,
        border: T.hairStrong,
        borderRadius: T.radius.lg,
        // The system keeps exactly one shadow, for things that leave the page.
        // A sheet floats above it, so it is the one that gets it.
        boxShadow: '0 20px 60px rgba(0,0,0,.4)',
        overflow: 'hidden',
      },
      sheetHead: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: T.gap.sm,
        padding: '12px 12px 10px',
        borderBottom: T.hair,
        flex: '0 0 auto',
      },
      sheetTitle: {
        fontSize: T.size.lg,
        fontWeight: T.weight.strong,
        lineHeight: T.leading.tight,
        letterSpacing: '0.231px',
        color: T.c.ink,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      sheetMeta: {
        marginTop: T.gap.xxs,
        fontSize: T.size.xs,
        letterSpacing: T.tracking.xs,
        color: T.c.caption,
        fontVariantNumeric: 'tabular-nums',
      },
      sheetClose: {
        flex: '0 0 auto',
        width: 28,
        height: 28,
        padding: 0,
        border: 'none',
        borderRadius: T.radius.pill,
        background: 'transparent',
        color: T.c.body,
        fontSize: 15,
        lineHeight: '24px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        transition: T.ease,
      },
      sheetBody: {
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        padding: T.gap.md,
        textAlign: 'left',
      },
      sheetText: {
        fontSize: T.size.sm,
        lineHeight: T.leading.loose,
        letterSpacing: T.tracking.sm,
        color: T.c.body,
        margin: '0 0 ' + T.gap.sm + 'px',
      },
      sheetKicker: {
        fontSize: T.size.xs,
        fontWeight: T.weight.strong,
        letterSpacing: T.tracking.xs,
        textTransform: 'uppercase',
        color: T.c.caption,
        margin: '0 0 ' + T.gap.xs + 'px',
      },
      sheetCode: {
        margin: 0,
        padding: T.gap.sm,
        borderRadius: T.radius.sm,
        background: T.c.surface,
        border: T.hair,
        fontFamily: T.mono,
        fontSize: T.size.xs,
        lineHeight: 1.6,
        color: T.c.body,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        maxHeight: '46vh',
        overflowY: 'auto',
      },
      sheetMuted: {
        fontSize: T.size.sm,
        letterSpacing: T.tracking.sm,
        color: T.c.caption,
        padding: '4px 0',
      },
      sheetError: {
        fontSize: T.size.sm,
        lineHeight: T.leading.loose,
        color: 'var(--dsw-alias-state-error-primary)',
        padding: '4px 0',
      },
      sheetFoot: {
        display: 'flex',
        justifyContent: 'flex-end',
        gap: T.gap.xxs,
        padding: '10px 12px',
        borderTop: T.hair,
        flex: '0 0 auto',
      },
    }

    /** Apple's only press state: every control shrinks 5% while held. */
    const press = {
      onMouseDown: (event) => { event.currentTarget.style.transform = T.press },
      onMouseUp: (event) => { event.currentTarget.style.transform = '' },
      onMouseLeave: (event) => { event.currentTarget.style.transform = '' },
    }

    /**
     * Which of the three origin marks a row carries. `origin` is the answer;
     * `source` is only the fallback for a host or payload old enough not to
     * send it, so an old server still gets a two-state chip instead of none.
     */
    function originKey(skill) {
      const origin = skill && skill.origin
      if (origin === 'bundled' || origin === 'edited' || origin === 'custom') return origin
      const source = skill && skill.source
      if (source === 'bundled') return 'bundled'
      if (source === 'custom') return 'custom'
      return ''
    }

    /** 出厂 / 出厂·已改 / 自定义 — a hairline chip, quiet enough for a narrow pane. */
    function SourceBadge({ skill }) {
      const origin = originKey(skill)
      // Nothing to say when the skill is exactly what the package ships — which
      // is every row on a fresh deck. The mark appears the moment a row differs.
      if (origin === 'bundled') return null
      const shipped = origin === 'bundled' || origin === 'edited'
      return h('span', {
        // A chip is not a click target for the row's action; see SkillRow.
        'data-deck-no-insert': '',
        title: ORIGIN_TITLE[origin] || '来源不明',
        style: {
          flex: '0 0 auto',
          fontSize: T.size.xs,
          lineHeight: '20px',
          padding: '0 9px',
          borderRadius: T.radius.pill,
          // 已改 keeps the shipped color but a dashed edge, so the two shipped
          // states read apart at 12px without a second color.
          border: '1px ' + (origin === 'edited' ? 'dashed' : 'solid') + ' var(--dsw-alias-border-l2)',
          color: shipped ? T.c.accent : T.c.mute,
          whiteSpace: 'nowrap',
        },
      }, ORIGIN_TEXT[origin] || '未知')
    }

    /**
     * One deck row. The name is the button that inserts the directive, and the
     * row around it is the same action for a bigger target. Anything that opts
     * out with `data-deck-no-insert` — the source chip today, an expand/toggle
     * control later — swallows its own clicks first, so the two never fight.
     */
    function SkillRow({
      skill, last, busy, off, note, hit, noteFresh,
      editingNote, noteDraft, onNoteChange, onNoteCommit, onNoteCancel,
      onActivate, onToggle, onOpen, onMenu,
    }) {
      const name = String((skill && skill.name) || '')
      const description = String((skill && skill.description) || '')
      const [hover, setHover] = useState(false)
      const [pressed, setPressed] = useState(false)
      const disabled = Boolean(busy)
      const isOff = Boolean(off)

      const activate = () => {
        if (disabled || isOff) return
        if (typeof onActivate === 'function') onActivate(skill)
      }

      const onRowClick = (event) => {
        const target = event && event.target
        if (target && typeof target.closest === 'function' && target.closest('[data-deck-no-insert]')) return
        activate()
      }

      return h('div', {
        role: 'listitem',
        onClick: onRowClick,
        onContextMenu: (event) => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          if (disabled) return
          if (typeof onMenu === 'function') onMenu(event, skill)
        },
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => {
          setHover(false)
          setPressed(false)
        },
        onMouseDown: () => {
          if (disabled || isOff) return
          setPressed(true)
        },
        onMouseUp: () => setPressed(false),
        style: Object.assign({}, last ? S.rowLast : S.row, {
          cursor: disabled ? 'progress' : (isOff ? 'default' : 'pointer'),
          // The hover wash is a block, not a stripe: it bleeds 8px past the text
          // on both sides so it reads as one row of the card rather than a label
          // background. Same padding back on the inside, so nothing moves.
          margin: '0 -8px',
          padding: '12px 8px',
          borderRadius: T.radius.sm,
          background: hover && !disabled && !isOff ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
          // While the wash is up, the divider under this row steps aside —
          // otherwise the block ends on a hard line and reads as a stripe again.
          borderBottomColor: hover && !disabled && !isOff ? 'transparent' : undefined,
          opacity: disabled ? 0.6 : (isOff ? 0.72 : 1),
          // Three layers of feedback, none over 160ms: a hover wash, a ring while
          // held, and a ring for the row that was just inserted. All of them are
          // rounded rings on the same footprint, so nothing pokes out of the card.
          transition: motion('background-color 110ms ease, box-shadow 160ms ease'),
          boxShadow: hit
            ? 'inset 0 0 0 1px var(--dsw-alias-brand-primary)'
            : (pressed && !disabled && !isOff ? 'inset 0 0 0 1px var(--dsw-alias-border-l2)' : 'none'),
        }),
      },
        h('div', { style: S.rowLine },
          h('button', {
            type: 'button',
            title: isOff ? '已关闭，先打开才能用' : '点击把 /' + name + ' 插入输入框',
            'aria-label': isOff ? name + '（已关闭）' : '插入指令 /' + name,
            disabled: disabled || isOff,
            onClick: (event) => {
              // The row fires the same insert; stop it so one click is one insert.
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              activate()
            },
            style: Object.assign({}, S.name, {
              flex: '1 1 auto',
              minWidth: 0,
              padding: 0,
              margin: 0,
              border: 'none',
              background: 'transparent',
              textAlign: 'left',
              cursor: 'inherit',
              fontFamily: 'inherit',
            }),
          }, name),
          h(SourceBadge, { skill }),
          // 打开目录: the same promise the settings page's 打开 makes, per row.
          // It carries the row's opt-out so one click stays one action — opening
          // a folder must never also paste a directive.
          h('button', {
            type: 'button',
            'data-deck-no-insert': '',
            title: '在系统的文件管理器里打开「' + name + '」的技能目录',
            'aria-label': '打开目录',
            disabled,
            onClick: (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              if (disabled) return
              if (typeof onOpen === 'function') onOpen(skill)
            },
            style: Object.assign({}, S.rowAction, { opacity: disabled ? 0.6 : 1 }),
          }, '打开目录'),
          h(HiddenSwitch, {
            // The switch shows whether this skill is enabled; flipping it writes
            // the opposite state to the host.
            on: !isOff,
            busy: disabled,
            label: isOff
              ? '打开「' + name + '」：回到已启用'
              : '关掉「' + name + '」：移到已关闭，技能文件夹与内容一个字节不动',
            onToggle: () => {
              if (typeof onToggle === 'function') onToggle(skill, !isOff)
            },
          })),
        description
          ? h('div', { style: S.desc, title: description }, description)
          : h('div', { style: S.desc }, h('span', { style: { color: T.c.caption } }, '（没有写描述）')),
        // 备注：一条细竖线挂在行下，不加前缀符号。编辑时同一位置换成输入框 ——
        // 不用 window.prompt，桌面壳的渲染进程对 prompt() 一律返回 null，点了等于没反应。
        editingNote
          ? h('input', {
              type: 'text',
              value: noteDraft,
              placeholder: '备注（只影响面板显示，回车保存，Esc 取消）',
              'data-deck-no-insert': '',
              'aria-label': '备注',
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              },
              onChange: (event) => {
                const next = event && event.target ? event.target.value : ''
                if (typeof onNoteChange === 'function') onNoteChange(String(next == null ? '' : next))
              },
              onKeyDown: (event) => {
                const key = event && event.key
                if (key === 'Enter') {
                  if (typeof event.preventDefault === 'function') event.preventDefault()
                  if (typeof onNoteCommit === 'function') onNoteCommit(noteDraft)
                } else if (key === 'Escape') {
                  if (typeof event.preventDefault === 'function') event.preventDefault()
                  if (typeof onNoteCancel === 'function') onNoteCancel()
                }
              },
              onBlur: () => {
                if (typeof onNoteCommit === 'function') onNoteCommit(noteDraft)
              },
              style: Object.assign({}, S.desc, {
                marginTop: 3,
                paddingTop: 2,
                paddingBottom: 2,
                paddingLeft: 10,
                border: 'none',
                borderBottom: '1px solid var(--dsw-alias-border-l1)',
                background: 'transparent',
                font: 'inherit',
                fontSize: T.size.sm,
                width: '100%',
                boxSizing: 'border-box',
                outline: 'none',
                color: 'var(--dsw-alias-label-secondary)',
              }),
            })
          : note
            ? h('div', {
                style: Object.assign({}, S.desc, {
                  marginTop: 3,
                  // Indent, not a coloured rule: the line already belongs to the
                  // row above it. A freshly saved note simply reads a shade
                  // brighter for a moment instead of lighting up a bar.
                  paddingLeft: 10,
                  color: noteFresh ? T.c.ink : T.c.caption,
                  transition: motion('color 200ms ease'),
                  whiteSpace: 'pre-wrap',
                }),
                title: '备注：' + note,
              }, note)
            : null,
      )
    }

    function Notice({ tone, message, code }) {
      const severe = tone === 'error'
      const good = tone === 'ok'
      return h('div', {
        role: severe ? 'alert' : 'status',
        style: {
          margin: '10px 2px 2px',
          padding: '8px 10px',
          borderRadius: T.radius.md,
          border: '1px solid ' + (severe
            ? 'var(--dsw-alias-state-error-primary)'
            : good
              ? 'var(--dsw-alias-brand-primary)'
              : 'var(--dsw-alias-border-l2)'),
          background: 'var(--dsw-alias-bg-layer-2)',
          color: severe
            ? 'var(--dsw-alias-state-error-primary)'
            : good
              ? 'var(--dsw-alias-brand-primary)'
              : 'var(--dsw-alias-label-secondary)',
          fontSize: T.size.sm,
          lineHeight: T.leading.body,
        },
      },
        message,
        code ? h('div', { style: Object.assign({}, S.mono, { marginTop: T.gap.xs }) }, code) : null)
    }

    function TextButton({ label, onClick, disabled, title }) {
      const [hover, setHover] = useState(false)
      const active = !disabled
      return h('button', {
        type: 'button',
        title: title || label,
        'aria-label': title || label,
        onClick,
        disabled: Boolean(disabled),
        onMouseEnter: () => setHover(true),
        onMouseLeave: (event) => { setHover(false); event.currentTarget.style.transform = '' },
        onMouseDown: (event) => { if (active) event.currentTarget.style.transform = T.press },
        onMouseUp: (event) => { event.currentTarget.style.transform = '' },
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: T.gap.xs,
          height: 32,
          padding: '0 15px',
          borderRadius: T.radius.sm,
          border: T.hairStrong,
          background: hover && active ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
          color: active ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-dimmed)',
          fontSize: T.size.sm,
          fontFamily: 'inherit',
          cursor: active ? 'pointer' : 'default',
          opacity: active ? 1 : 0.65,
        },
      }, label)
    }

    /**
     * The per-row switch. On = the skill is in the list and its name inserts a
     * directive; off = it is pulled from the list while its folder sits on disk
     * untouched.
     *
     * It must never insert: it carries `data-deck-no-insert` — the same opt-out
     * the source chip uses — and stops its own click, so the row's insert handler
     * never sees it.
     */
    function HiddenSwitch({ on, busy, label, onToggle }) {
      const [hover, setHover] = useState(false)
      // A keyboard user needs to see where they are; position alone is not enough.
      const [focused, setFocused] = useState(false)
      const active = !busy
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(on),
        'aria-label': label,
        title: label,
        'data-deck-no-insert': '',
        disabled: Boolean(busy),
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        onFocus: () => setFocused(true),
        onBlur: () => setFocused(false),
        onClick: (event) => {
          // One click, one switch: the row behind must not also fire an insert.
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (!active) return
          if (typeof onToggle === 'function') onToggle(!on)
        },
        style: {
          position: 'relative',
          flex: '0 0 auto',
          width: 28,
          height: 16,
          padding: 0,
          margin: 0,
          borderRadius: T.radius.pill,
          border: '1px solid ' + (on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)'),
          background: on ? 'var(--dsw-alias-brand-primary)' : 'transparent',
          cursor: active ? 'pointer' : 'progress',
          opacity: active ? 1 : 0.5,
          outline: (hover || focused) && active ? '2px solid var(--dsw-alias-interactive-bg-hover)' : 'none',
          outlineOffset: 1,
          transition: motion('background 150ms ease, border-color 150ms ease'),
        },
      },
        h('span', {
          'aria-hidden': 'true',
          style: {
            position: 'absolute',
            top: 2,
            left: on ? 14 : 2,
            width: 10,
            height: 10,
            borderRadius: '50%',
            background: on ? 'var(--dsw-alias-bg-layer-1, #fff)' : 'var(--dsw-alias-label-tertiary)',
            transition: motion('left 150ms ease'),
          },
        }))
    }

    /* --------------------------------------------------------------- views */


    /* ------------------------------------------------------------- grouping */

    /**
     * Right-click menu for one row. Everything here is display-only state: the
     * skill file and the skill itself are untouched, so a wrong click costs an
     * arrangement, never a skill.
     */
    /**
     * Second level: one skill's SKILL.md, read in place. A sheet rather than a
     * file-manager handoff — the pane stays put, and the same 18px / hairline
     * language carries up a level. Esc and a click on the scrim both close it;
     * the sheet swallows its own clicks so a drag inside never dismisses it.
     */
    function DetailSheet({ name, directory, data, error, loading, onClose, onOpenDir, onCopyPath }) {
      useEffect(() => {
        const onKey = (event) => {
          if (event && event.key === 'Escape') onClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])

      const originText = data && data.origin ? (ORIGIN_TEXT[data.origin] || '') : ''
      const metaLine = [
        originText,
        data && typeof data.chars === 'number' ? data.chars + ' 字符' : '',
      ].filter(Boolean).join(' · ')

      return h('div', {
        style: S.scrim,
        onClick: onClose,
        role: 'presentation',
      },
        h('div', {
          style: S.sheet,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': name + ' 的详情',
          onClick: (event) => event.stopPropagation(),
        },
          h('div', { style: S.sheetHead },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: S.sheetTitle, title: name }, name),
              metaLine ? h('div', { style: S.sheetMeta }, metaLine) : null),
            h('button', {
              type: 'button',
              style: S.sheetClose,
              title: '关闭（Esc）',
              'aria-label': '关闭详情',
              onClick: onClose,
              onMouseDown: (event) => { event.currentTarget.style.transform = T.press },
              onMouseUp: (event) => { event.currentTarget.style.transform = '' },
              onMouseLeave: (event) => { event.currentTarget.style.transform = '' },
            }, '\u2715')),
          h('div', { style: S.sheetBody },
            loading ? h('div', { style: S.sheetMuted }, '正在读 SKILL.md…') : null,
            error ? h('div', { style: S.sheetError }, error) : null,
            data && data.description
              ? h('div', { style: S.sheetText }, data.description)
              : null,
            data && data.body
              ? h('div', null,
                  h('div', { style: S.sheetKicker }, 'SKILL.md'),
                  h('pre', { style: S.sheetCode }, data.body))
              : null,
            data && data.truncated
              ? h('div', { style: S.sheetMuted }, '正文超过 200000 字符，后面截掉了。')
              : null),
          h('div', { style: S.sheetFoot },
            directory
              ? h(TextButton, { label: '打开目录', title: '在文件管理器里打开这个技能的目录', onClick: onOpenDir })
              : null,
            directory
              ? h(TextButton, { label: '复制路径', title: '把 SKILL.md 的路径复制到剪贴板', onClick: onCopyPath })
              : null)))
    }

    function SkillMenu({ at, skill, groups, currentGroup, onAssign, onNote, onOpen, onDetail, onClose }) {
      const name = String((skill && skill.name) || '')
      const item = (key, label, onClick, danger) => h('button', {
        key,
        type: 'button',
        'data-deck-no-insert': '',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          onClick()
          onClose()
        },
        onMouseDown: (event) => { event.currentTarget.style.transform = T.press },
        onMouseUp: (event) => { event.currentTarget.style.transform = '' },
        onMouseLeave: (event) => { event.currentTarget.style.transform = '' },
        style: Object.assign({}, S.menuItem, danger ? { color: 'var(--dsw-alias-state-error-primary)' } : {}),
      }, label)

      return h('div', {
        style: Object.assign({}, S.menu, { left: at.x, top: at.y }),
        onMouseLeave: onClose,
        role: 'menu',
      },
        h('div', { style: S.menuTitle, title: name }, name),
        // 详情 sits at the very top: it is the one thing you reach for without
        // knowing the menu yet, and it is read-only.
        item('detail', '查看详情（SKILL.md）', () => onDetail(skill)),
        h('div', { style: S.menuSep }),
        groups.length > 0
          ? h('div', { style: S.menuGroup }, groups.map((group) => item(
              'g-' + group.id,
              (currentGroup === group.id ? '✓ ' : '　') + group.name,
              () => onAssign(name, group.id),
            )))
          : h('div', { style: S.menuEmpty }, '还没有分组，先在「分组管理」里建一个'),
        item('ungroup', '移出分组', () => onAssign(name, '')),
        h('div', { style: S.menuSep }),
        item('note', '备注…', () => onNote(name)),
        item('open', '打开目录', () => onOpen(skill)),
      )
    }

    /**
     * Create, rename and delete groups. Deleting a group only ungroups the skills
     * in it — no skill is ever touched, so there is nothing to confirm away.
     */
    function GroupManager({ groups, onClose, onChange }) {
      const [draft, setDraft] = useState('')
      const [editing, setEditing] = useState('')
      const [editingName, setEditingName] = useState('')

      const add = () => {
        const name = String(draft || '').trim()
        if (!name) return
        const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
        setDraft('')
        onChange(groups.concat([{ id, name }]))
      }

      return h('div', { style: S.gm },
        h('div', { style: S.gmHead }, '分组管理'),
        groups.length === 0
          ? h('div', { style: S.gmEmpty }, '还没有分组。建一个，然后把技能右键移进去。')
          : h('div', { style: { marginBottom: 8 } }, groups.map((group) => h('div', { key: group.id, style: S.gmRow },
              editing === group.id
                ? h('input', {
                    value: editingName,
                    onChange: (event) => setEditingName(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key !== 'Enter') return
                      const name = String(editingName || '').trim()
                      setEditing('')
                      if (!name) return
                      onChange(groups.map((entry) => (entry.id === group.id ? { id: entry.id, name } : entry)))
                    },
                    style: S.gmInput,
                  })
                : h('span', { style: Object.assign({}, S.gmName, { flex: '1 1 auto' }), title: group.name }, group.name),
              editing === group.id
                ? h(TextButton, {
                    label: '确定',
                    onClick: () => {
                      const name = String(editingName || '').trim()
                      setEditing('')
                      if (!name) return
                      onChange(groups.map((entry) => (entry.id === group.id ? { id: entry.id, name } : entry)))
                    },
                  })
                : h(TextButton, {
                    label: '改名',
                    onClick: () => {
                      setEditing(group.id)
                      setEditingName(group.name)
                    },
                  }),
              h(TextButton, {
                label: '删除',
                title: '只解散分组，组里的技能会回到未分组',
                onClick: () => onChange(groups.filter((entry) => entry.id !== group.id)),
              })))),
        h('div', { style: S.gmRow },
          h('input', {
            value: draft,
            placeholder: '新分组名',
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') add()
            },
            style: S.gmInput,
          }),
          h(TextButton, { label: '新建', disabled: !String(draft || '').trim(), onClick: add })),
        h('div', { style: S.gmFoot },
          h(TextButton, { label: '收起', onClick: onClose })),
      )
    }


    function SkillsPane({ sessionId }) {
      const [payload, setPayload] = useState(null)
      const [failure, setFailure] = useState('')
      const [loading, setLoading] = useState(true)
      /** What the last click did: inserted, held back, or refused. */
      const [feedback, setFeedback] = useState(null)
      /** The one row currently being checked, so a second click cannot double-insert. */
      const [busyName, setBusyName] = useState('')
      /** The names the host says are switched off — drawn as the 已关闭 section. */
      const [hiddenNames, setHiddenNames] = useState([])
      /** Groups and per-skill notes. Display-only state, saved through the host. */
      const [panelData, setPanelData] = useState({ groups: [], skills: {} })
      const [groupsOpen, setGroupsOpen] = useState(false)
      /** Where the right-click menu is, and on which row. */
      const [menu, setMenu] = useState(null)
      /** 查看详情: null, or { name, directory, loading, error, data }. */
      const [detail, setDetail] = useState(null)
      /** The row whose note is being typed inline, and what has been typed so far. */
      const [noteEdit, setNoteEdit] = useState('')
      const [noteDraft, setNoteDraft] = useState('')
      /** Set by Esc, so the blur that follows the unmount cannot save the draft. */
      const noteCancelled = useRef(false)
      /** The row that just landed in the composer, and the row whose note just saved. */
      const [hitName, setHitName] = useState('')
      const [freshNote, setFreshNote] = useState('')
      const hitTimer = useRef(null)
      const noteTimer = useRef(null)
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = useCallback(() => {
        setLoading(true)
        fetchList()
          .then((next) => {
            if (!alive.current) return
            setPayload(next)
            // The list never carries a switched-off skill, so the names of those
            // come from the same payload — one round trip, one truth.
            setHiddenNames(Array.isArray(next.hidden) ? next.hidden.filter((name) => typeof name === 'string') : [])
            setPanelData(next.panel && typeof next.panel === 'object'
              ? next.panel
              : { groups: [], skills: {} })
            setFailure('')
          })
          .catch((error) => {
            if (!alive.current) return
            setFailure(String((error && error.message) || error))
          })
          .then(() => {
            if (alive.current) setLoading(false)
          })
      }, [])

      // Mount, session switch and the refresh button all land here.
      useEffect(() => {
        load()
      }, [load, sessionId])

      /**
       * Click: validate the body first (GET /check), then put the directive in
       * the composer. A skill whose SKILL.md is gone answers ok:false, and that
       * becomes a readable notice — never a silent no-op and never a slash
       * command that would load nothing.
       */
      const insert = useCallback((skill) => {
        const name = String((skill && skill.name) || '')
        // One check in flight at a time: a second click must not queue a second
        // directive into the same draft.
        if (!name || busyName) return
        setBusyName(name)
        setFeedback(null)
        fetchCheck(name)
          .then((check) => {
            if (!alive.current) return
            if (check.ok !== true) {
              const message = check.error && check.error.message
                ? check.error.message
                : '技能「' + name + '」校验没通过'
              setFeedback({ tone: 'error', message })
              return
            }
            const text = typeof check.invocation === 'string' && check.invocation.length > 0
              ? check.invocation
              : '/' + name + '\n'
            const via = insertIntoComposer(text)
            if (via) {
              setFeedback({ tone: 'ok', message: '已插入 ' + text.trim() + '，回车就能加载这个技能' })
              flash(setHitName, hitTimer, name, 1200)
              return
            }
            pendingInsert = { text, name, sessionId: String(sessionId || '') }
            setFeedback({
              tone: 'warn',
              message: '输入框还没准备好，指令已记下：回到这个会话后自动插入 ' + text.trim(),
            })
          })
          .catch((error) => {
            if (!alive.current) return
            setFeedback({ tone: 'error', message: String((error && error.message) || error) })
          })
          .then(() => {
            if (alive.current) setBusyName('')
          })
      }, [busyName, sessionId])

      /**
       * Switch one skill off or on. One write at a time, like a click: the row
       * being written goes busy and every row is disabled meanwhile, so a second
       * switch cannot race the list into a stale state. A refusal is a readable
       * notice — silence would look like a switch that worked.
       */
      const toggleHidden = useCallback((candidate, nextHidden) => {
        // Accepts a row's skill entry or a bare name: the hidden drawer has no entry.
        const name = candidate && typeof candidate === 'object'
          ? String(candidate.name || '')
          : String(candidate || '')
        if (!name || busyName) return
        const wanted = Boolean(nextHidden)
        setBusyName(name)
        setFeedback(null)
        postHidden(name, wanted)
          .then((result) => {
            if (!alive.current) return
            const nextNames = Array.isArray(result.hidden)
              ? result.hidden.filter((entry) => typeof entry === 'string')
              : []
            setHiddenNames(nextNames)
            if (Array.isArray(result.skills)) {
              // Straight from the host: the row, the section it left and the
              // section it landed in all move in the same update, so switching one
              // off shows 已关闭 without waiting for a refresh.
              setPayload((previous) => (previous
                ? Object.assign({}, previous, {
                    skills: result.skills,
                    // An older host answers without the switched-off entries: draw
                    // them from the names it did send, so a version skew still shows
                    // 已关闭 instead of dropping the skill off the panel.
                    hiddenSkills: Array.isArray(result.hiddenSkills)
                      ? result.hiddenSkills
                      : nextNames.map((entryName) => ({ name: entryName })),
                    hidden: nextNames,
                  })
                : previous))
              setFeedback({
                tone: 'ok',
                message: wanted
                  ? '已关掉「' + name + '」：它移到下面的「已关闭」，技能文件夹与内容一个字节没动'
                  : '已打开「' + name + '」：回到「已启用」，点名字可以插入了',
              })
            } else {
              // No list came back: re-read rather than guess what it looks like.
              load()
              setFeedback({ tone: 'warn', message: '开关已生效，正在重新读取列表…' })
            }
          })
          .catch((error) => {
            if (!alive.current) return
            setFeedback({ tone: 'error', message: '开关没生效：' + String((error && error.message) || error) })
          })
          .then(() => {
            if (alive.current) setBusyName('')
          })
      }, [busyName, load])

      /** Save the whole panel state; the host answers with what it kept. */
      const persistPanel = useCallback((next) => {
        setPanelData(next)
        postPanel(next)
          .then((result) => {
            if (!alive.current) return
            if (result && result.panel) setPanelData(result.panel)
          })
          .catch((error) => {
            if (!alive.current) return
            setFeedback({ tone: 'error', message: '分组没保存上：' + String((error && error.message) || error) })
          })
      }, [])

      const groupOf = (name) => {
        const entry = panelData.skills && panelData.skills[name]
        return entry && entry.group ? entry.group : ''
      }
      const noteOf = (name) => {
        const entry = panelData.skills && panelData.skills[name]
        return entry && entry.note ? entry.note : ''
      }

      /**
       * Assign, unassign or annotate one skill. An entry that ends up empty is
       * dropped, so the state file only ever holds real decisions.
       */
      const setSkillField = (name, patch) => {
        const skills = Object.assign({}, panelData.skills)
        const current = Object.assign({ group: '', note: '' }, skills[name] || {})
        const nextEntry = Object.assign({}, current, patch)
        if (!nextEntry.group && !nextEntry.note) delete skills[name]
        else skills[name] = nextEntry
        persistPanel(Object.assign({}, panelData, { groups: panelData.groups || [], skills }))
      }

      /**
       * One row, one short mark, then back to normal: the click that caused it is
       * already done, so this only says where it landed. Nothing here waits.
       */
      const flash = (setter, timer, name, ms) => {
        if (timer.current) clearTimeout(timer.current)
        setter(name)
        timer.current = setTimeout(() => {
          if (alive.current) setter('')
        }, ms)
      }

      /**
       * Note editing is inline, never window.prompt: the desktop shell's
       * renderer answers prompt() with null, so a prompt here looked like a
       * click that did nothing. One row, one text box, Enter saves.
       */
      const askNote = (name) => {
        noteCancelled.current = false
        setNoteDraft(noteOf(name))
        setNoteEdit(name)
      }

      const cancelNote = () => {
        noteCancelled.current = true
        setNoteEdit('')
        setNoteDraft('')
      }

      const commitNote = (value) => {
        const name = noteEdit
        if (!name) return
        if (noteCancelled.current) {
          noteCancelled.current = false
          setNoteEdit('')
          setNoteDraft('')
          return
        }
        const next = String(value === null || value === undefined ? '' : value).trim()
        setNoteEdit('')
        setNoteDraft('')
        if (next !== noteOf(name)) {
          setSkillField(name, { note: next })
          flash(setFreshNote, noteTimer, name, 700)
        }
      }

      /**
       * Open one skill's directory. Same receipt as the settings page's 打开, so
       * a deployment without the host capability says so and hands over the
       * path instead of leaving a dead button or a false "opened".
       */
      const openSkillDir = useCallback((skill) => {
        openDirectoryNote(skillDirectory(skill)).then((note) => {
          if (alive.current) setFeedback(note)
        })
      }, [])

      /** Right-click → 查看详情: open the sheet empty, then fill it. */
      const openDetail = useCallback((skill) => {
        const name = String((skill && skill.name) || '')
        if (!name) return
        const directory = skillDirectory(skill)
        setDetail({ name, directory, loading: true, error: '', data: null })
        fetchDetail(name).then((payload) => {
          if (!alive.current) return
          setDetail((prev) => (prev && prev.name === name
            ? Object.assign({}, prev, { loading: false, data: payload })
            : prev))
        }).catch((thrown) => {
          if (!alive.current) return
          setDetail((prev) => (prev && prev.name === name
            ? Object.assign({}, prev, { loading: false, error: String((thrown && thrown.message) || thrown) })
            : prev))
        })
      }, [])

      const closeDetail = useCallback(() => setDetail(null), [])

      // A notice is a receipt, not a permanent banner: let it fade.
      useEffect(() => {
        if (!feedback) return undefined
        const timer = setTimeout(() => {
          if (alive.current) setFeedback(null)
        }, 4500)
        return () => clearTimeout(timer)
      }, [feedback])

      // Coming back to the window re-scans too, so a folder copied in Explorer
      // shows up without hunting for the button.
      useEffect(() => {
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') load()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => document.removeEventListener('visibilitychange', onVisible)
      }, [load])

      const skills = payload && Array.isArray(payload.skills) ? payload.skills : []
      // Switched-off skills keep their own entries, so they render as real rows in
      // their own section instead of vanishing into a name-only drawer. An older
      // host only ships the names: draw them anyway, so a version skew can never
      // make a switched-off skill look deleted.
      const hiddenSkills = payload && Array.isArray(payload.hiddenSkills)
        ? payload.hiddenSkills
        : hiddenNames.map((name) => ({ name }))
      // Folders the scanner refused. Silent skipping reads as "the plugin is
      // broken", so the reason is on screen next to the button that rescanned.
      const skippedList = payload && Array.isArray(payload.skipped) ? payload.skipped : []
      const dataDir = payload && typeof payload.dataDir === 'string' ? payload.dataDir : ''
      const skillsDir = payload && typeof payload.skillsDir === 'string' ? payload.skillsDir : ''
      const problem = payload && payload.error && typeof payload.error === 'object' ? payload.error : null

      const notice = failure
        ? { tone: 'error', message: failure, code: '' }
        : problem
          ? {
              tone: SOFT_CODES[problem.code] ? 'warn' : 'error',
              message: String(problem.message || '读取失败'),
              code: String(problem.code || ''),
            }
          : null

      const groups = Array.isArray(panelData.groups) ? panelData.groups : []
      const knownGroupIds = new Set(groups.map((group) => group.id))
      // Every skill lands in exactly one bucket: its group, or 未分组 when it has
      // none — including a group that was deleted out from under it.
      const buckets = groups.map((group) => ({
        id: group.id,
        title: group.name,
        items: skills.filter((skill) => groupOf(skill.name) === group.id),
      }))
      buckets.push({
        id: '',
        title: groups.length > 0 ? '未分组' : '已启用',
        items: skills.filter((skill) => {
          const assigned = groupOf(skill.name)
          return !assigned || !knownGroupIds.has(assigned)
        }),
      })
      const showEmpty = payload && skills.length === 0 && !failure
      // List empty because everything in it was switched off reads differently
      // from a data directory nobody has filled yet — say which one it is.
      const allHidden = skills.length === 0 && hiddenNames.length > 0

      // Two lines, like the host's own sub-nav: a 21px title and one meta line
      // that carries the count. Actions sit to the right, not in the flow.
      const headerMetaText = loading && !payload
        ? '正在读取…'
        : hiddenNames.length > 0
          // Say both numbers: the list is shorter than the disk, and pretending
          // otherwise would make a switched-off skill look deleted.
          ? skills.length + ' 个已启用 · ' + hiddenNames.length + ' 个已关闭'
          : skills.length + ' 个技能 · 点名字插入指令'

      return h('div', { style: S.root },
        h('div', { style: S.header },
          h('div', { style: S.headerText },
            h('h2', { style: S.headerTitle }, '画图技能'),
            h('div', {
              style: S.headerMeta,
              title: '点技能名把 /技能名 插进输入框，回车就加载',
            }, headerMetaText)),
          h('div', { style: S.headerActions },
            h(TextButton, {
              label: groupsOpen ? '收起分组' : '分组管理',
              title: '建分组、改名、删除；右键技能可以移进分组',
              onClick: () => setGroupsOpen((open) => !open),
            }),
            h(TextButton, {
              label: loading ? '刷新中' : '刷新',
              title: '重新扫描数据目录',
              disabled: loading,
              onClick: load,
            }))),
        h('div', { style: S.body },
          feedback ? h(Notice, feedback) : null,
          notice ? h(Notice, notice) : null,
          !payload && loading
            ? h('div', { style: S.empty }, h('div', { style: S.emptyTitle }, '正在读取数据目录…'))
            : null,
          showEmpty
            ? h('div', { style: S.empty },
                h('div', { style: S.emptyTitle }, allHidden
                  ? '技能都被关掉了（' + hiddenNames.length + ' 个）'
                  : '数据目录里还没有技能'),
                dataDir ? h('div', { style: Object.assign({}, S.mono, { marginBottom: 2 }) }, dataDir) : null,
                skillsDir ? h('div', { style: S.mono }, skillsDir) : null,
                h('div', { style: S.hint }, allHidden
                  ? '技能文件夹都还在原地，在下面的「已关闭」里把它们打开就回到已启用。'
                  : '把带 SKILL.md 的技能文件夹放进技能目录，点右上角「刷新」就会出现在这里。'))
            : null,
          groupsOpen
            ? h(GroupManager, {
                groups,
                onClose: () => setGroupsOpen(false),
                onChange: (nextGroups) => persistPanel(Object.assign({}, panelData, {
                  groups: nextGroups,
                  skills: panelData.skills || {},
                })),
              })
            : null,
          skills.length > 0
            ? buckets.map((bucket) => (bucket.items.length === 0
                ? null
                : h('section', { key: 'bucket-' + bucket.id, style: S.groupCard },
                    h('div', { style: S.groupHead },
                      h('div', { style: S.groupTitle }, bucket.title),
                      h('div', { style: S.groupCount }, String(bucket.items.length))),
                    h('div', { role: 'list', style: S.groupList },
                          bucket.items.map((skill, index) => h(SkillRow, {
                            key: String((skill && skill.name) || index),
                            skill,
                            note: noteOf(skill.name),
                            hit: hitName === String((skill && skill.name) || ''),
                            noteFresh: freshNote === String((skill && skill.name) || ''),
                            editingNote: noteEdit === String((skill && skill.name) || ''),
                            noteDraft,
                            onNoteChange: setNoteDraft,
                            onNoteCommit: commitNote,
                            onNoteCancel: cancelNote,
                            last: index === bucket.items.length - 1,
                            busy: Boolean(busyName),
                            onActivate: insert,
                            onToggle: toggleHidden,
                            onOpen: openSkillDir,
                            onMenu: (event, target) => {
                              const src = (event && event.nativeEvent) || event || {}
                              setMenu({
                                x: Number(src.clientX || 0),
                                y: Number(src.clientY || 0),
                                skill: target,
                              })
                            },
                          }))))))
            : null,
          skippedList.length > 0
            ? h('section', { style: S.groupCard },
                h('div', { style: S.groupHead },
                  h('div', { style: S.groupTitle }, '跳过'),
                  h('div', { style: S.groupCount }, String(skippedList.length))),
                h('div', { role: 'list', style: S.groupList },
                  skippedList.map((item, index) => h('div', {
                    key: String((item && item.dir) || index),
                    role: 'listitem',
                    style: Object.assign({}, S.row, {
                      borderBottom: index === skippedList.length - 1 ? 'none' : T.hair,
                    }),
                  },
                    h('div', { style: S.rowLine },
                      h('span', { style: Object.assign({}, S.name, { flex: '1 1 auto', minWidth: 0 }), title: String((item && item.dir) || '') },
                        String((item && item.dir) || '')),
                      h('span', { style: Object.assign({}, S.desc, { flex: '0 1 auto', textAlign: 'right' }) },
                        String((item && item.reason) || '')))))))
            : null,
          hiddenSkills.length > 0
            ? h('section', { style: S.groupCard },
                h('div', { style: S.groupHead },
                  h('div', { style: S.groupTitle }, '已关闭'),
                  h('div', { style: S.groupCount }, String(hiddenSkills.length))),
                h('div', { role: 'list', style: S.groupList },
                  hiddenSkills.map((skill, index) => h(SkillRow, {
                    key: String((skill && skill.name) || index),
                    skill,
                    off: true,
                    last: index === hiddenSkills.length - 1,
                    busy: Boolean(busyName),
                    onActivate: insert,
                    onToggle: toggleHidden,
                    onOpen: openSkillDir,
                  }))))
            : null,
        ),
        menu
          ? h(SkillMenu, {
              at: { x: Math.max(8, menu.x), y: Math.max(8, menu.y) },
              skill: menu.skill,
              groups,
              currentGroup: menu.skill ? groupOf(menu.skill.name) : '',
              onAssign: (name, groupId) => setSkillField(name, { group: groupId }),
              onNote: askNote,
              onOpen: openSkillDir,
              onDetail: openDetail,
              onClose: () => setMenu(null),
            })
          : null,
        detail
          ? h(DetailSheet, {
              name: detail.name,
              directory: detail.directory,
              data: detail.data,
              error: detail.error,
              loading: detail.loading,
              onClose: closeDetail,
              onOpenDir: () => openSkillDir({ name: detail.name, directory: detail.directory }),
              onCopyPath: () => copyText(skillManifest({ directory: detail.directory })),
            })
          : null,
      )
    }

    /* ------------------------------------------------------------ settings */

    /** A path row: the absolute path itself, plus 复制 and 打开 beside it. */
    function PathRow({ path, onCopy, onOpen }) {
      const value = String(path || '')
      const empty = value.length === 0
      return h('div', { style: S.pathRow },
        h('code', {
          title: empty ? '宿主还没报出这个路径' : value,
          style: empty
            ? Object.assign({}, S.pathText, { fontStyle: 'italic', color: 'var(--dsw-alias-label-caption)' })
            : S.pathText,
        }, empty ? '宿主还没报出这个路径' : value),
        h(TextButton, { label: '复制', title: '复制这个绝对路径', disabled: empty, onClick: () => onCopy(value) }),
        h(TextButton, { label: '打开', title: '在系统文件管理器里打开这个目录', disabled: empty, onClick: () => onOpen(value) }),
      )
    }

    /** The one loud control on this page. Nothing else competes with it. */
    function PrimaryButton({ label, onClick, disabled, title }) {
      const [hover, setHover] = useState(false)
      const active = !disabled
      return h('button', {
        type: 'button',
        title: title || label,
        'aria-label': title || label,
        onClick,
        disabled: Boolean(disabled),
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 25,
          padding: '0 10px',
          borderRadius: T.radius.sm,
          border: '1px solid var(--dsw-alias-brand-primary)',
          background: hover && active ? 'var(--dsw-alias-brand-primary)' : 'transparent',
          color: hover && active ? 'var(--dsw-alias-bg-layer-1, #fff)' : 'var(--dsw-alias-brand-primary)',
          fontSize: T.size.sm,
          fontWeight: T.weight.strong,
          fontFamily: 'inherit',
          cursor: active ? 'pointer' : 'default',
          opacity: active ? 1 : 0.6,
        },
      }, label)
    }

    /** 补了 / 跳过 / 失败, each with the names behind the number. */
    function RestoreSummary({ result }) {
      const seeded = Array.isArray(result.seeded) ? result.seeded : []
      const skipped = Array.isArray(result.skipped) ? result.skipped : []
      const failed = Array.isArray(result.failed) ? result.failed : []
      const line = (prefix, names, suffix) => names.length === 0
        ? prefix + ' 0 个' + (suffix || '')
        : prefix + ' ' + names.length + ' 个' + (suffix || '') + '：' + names.join('、')
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
        h('div', { style: S.statLine }, line('补了', seeded)),
        h('div', { style: S.statLine }, line('跳过', skipped, '（原本就在，一个字节没动）')),
        failed.length === 0
          ? h('div', { style: S.statLine }, '失败 0 个')
          : h('div', null,
              h('div', { style: Object.assign({}, S.statLine, { color: 'var(--dsw-alias-state-error-primary)' }) }, '失败 ' + failed.length + ' 个：'),
              failed.map((item, index) => h('div', {
                key: (item && item.name) || index,
                style: Object.assign({}, S.nameList, { color: 'var(--dsw-alias-state-error-primary)' }),
              }, '· ' + String((item && item.name) || '（没有名字）') + ' — ' + String((item && item.reason) || '没有给出原因')))))
    }

    /**
     * The settings page: where the deck keeps its files, and the two repairs a
     * person actually asks for — scan again, and put back a factory template
     * they deleted. Registering it at `settings.plugins.tab` is what makes it
     * appear inside DSH's own 设置 → 插件 area rather than only in the sidebar.
     */
    function SettingsPane() {
      const [payload, setPayload] = useState(null)
      const [failure, setFailure] = useState('')
      const [loading, setLoading] = useState(true)
      /** The last copy / open / restore receipt. */
      const [note, setNote] = useState(null)
      /** Two-step: the button arms first, nothing touches the disk until 确认. */
      const [confirming, setConfirming] = useState(false)
      const [restoring, setRestoring] = useState(false)
      /** The last restore's own numbers, kept until the next one replaces it. */
      const [restore, setRestore] = useState(null)
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const load = useCallback(() => {
        setLoading(true)
        fetchList()
          .then((next) => {
            if (!alive.current) return
            setPayload(next)
            setFailure('')
          })
          .catch((error) => {
            if (alive.current) setFailure(String((error && error.message) || error))
          })
          .then(() => {
            if (alive.current) setLoading(false)
          })
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const copy = useCallback((value) => {
        copyText(value).then((ok) => {
          if (!alive.current) return
          setNote(ok
            ? { tone: 'ok', message: '路径已复制，可以直接粘到资源管理器' }
            : { tone: 'error', message: '复制没成功：路径就在上面，选中就能复制' })
        })
      }, [])

      const open = useCallback((value) => {
        openDirectoryNote(value).then((note) => {
          if (alive.current) setNote(note)
        })
      }, [])

      const runRestore = useCallback(() => {
        if (restoring) return
        setRestoring(true)
        setConfirming(false)
        setRestore(null)
        setNote(null)
        postRestore()
          .then((result) => {
            if (!alive.current) return
            setRestore(result)
            if (Array.isArray(result.skills)) {
              // Straight from the host: the restored row and the page it lands on
              // cannot disagree.
              setPayload((previous) => (previous ? Object.assign({}, previous, { skills: result.skills }) : previous))
            } else {
              load()
            }
            const seeded = Array.isArray(result.seeded) ? result.seeded.length : 0
            const skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
            const failed = Array.isArray(result.failed) ? result.failed.length : 0
            setNote({
              tone: failed > 0 || result.ok === false ? 'warn' : 'ok',
              message: '恢复出厂完成：补了 ' + seeded + ' 个，跳过 ' + skipped + ' 个，失败 ' + failed + ' 个',
            })
          })
          .catch((error) => {
            if (!alive.current) return
            setNote({ tone: 'error', message: '恢复出厂没成功：' + String((error && error.message) || error) })
          })
          .then(() => {
            if (alive.current) setRestoring(false)
          })
      }, [restoring, load])

      const skills = payload && Array.isArray(payload.skills) ? payload.skills : []
      const hidden = payload && Array.isArray(payload.hidden) ? payload.hidden : []
      const dataDir = payload && typeof payload.dataDir === 'string' ? payload.dataDir : ''
      const skillsDir = payload && typeof payload.skillsDir === 'string' ? payload.skillsDir : ''
      const problem = payload && payload.error && typeof payload.error === 'object' ? payload.error : null

      return h('div', { style: S.settings },
        failure
          ? h(Notice, { tone: 'error', message: failure })
          : problem
            ? h(Notice, {
                tone: SOFT_CODES[problem.code] ? 'warn' : 'error',
                message: String(problem.message || '读取失败'),
                code: String(problem.code || ''),
              })
            : null,

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '数据目录'),
          h('div', { style: S.cardHint }, '插件把自己的技能和状态放在这里，不读也不写 DSH 的全局技能目录。'),
          h(PathRow, { path: dataDir, onCopy: copy, onOpen: open })),

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '技能目录'),
          h('div', { style: S.cardHint }, '每个带 SKILL.md 的子文件夹就是一个技能；放进来点「重新扫描」就会出现。'),
          h(PathRow, { path: skillsDir, onCopy: copy, onOpen: open })),

        h('div', { style: S.card },
          h('div', { style: S.rowBetween },
            h('div', { style: S.statLine },
              loading && !payload
                ? '正在读取…'
                : skills.length + ' 个技能' + (hidden.length > 0 ? ' · ' + hidden.length + ' 个已关掉' : '')),
            h(TextButton, {
              label: loading ? '扫描中' : '重新扫描',
              title: '重新扫一遍技能目录，新增的删掉的都立刻反映',
              disabled: loading,
              onClick: load,
            })),
          h('div', { style: S.cardHint }, '重新扫描只读目录，不改任何文件；列表就是磁盘此刻的样子。')),

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '恢复出厂模板'),
          h('div', { style: S.cardHint },
            '只补缺：删掉的出厂技能补回来；自己建的技能一个不碰；改过的出厂技能不被覆盖。'),
          restoring
            ? h('div', { style: S.rowBetween }, h('span', { style: S.cardHint }, '正在恢复…'), null)
            : confirming
              ? h('div', { style: Object.assign({}, S.rowBetween, { justifyContent: 'flex-start' }) },
                  h(PrimaryButton, { label: '确认恢复（只补缺）', title: '确认执行恢复出厂', onClick: runRestore }),
                  h(TextButton, { label: '取消', title: '不恢复', onClick: () => setConfirming(false) }))
              : h('div', null,
                  h(PrimaryButton, {
                    label: '恢复出厂模板',
                    title: '先点一次，再确认一次才真的执行',
                    onClick: () => {
                      setNote(null)
                      setConfirming(true)
                    },
                  })),
          restore ? h(RestoreSummary, { result: restore }) : null),

        note ? h(Notice, note) : null,
      )
    }

    /* ------------------------------------------------------- the tab pages --- */

    /** The two pages this tab holds: the deck's list, and the settings page. */
    const PANES = [
      { id: 'skills', label: '技能' },
      { id: 'settings', label: '设置' },
    ]

    /**
     * The tab body: a two-page split with a hairline strip on top.
     *
     * 设置 draws the very same SettingsPane the host's own
     * `settings.plugins.tab` draws — one component, two places, so the two can
     * never drift apart. Only the active page is mounted: switching back to 技能
     * re-reads the directory, which is the behaviour a person coming back from
     * the settings page wants anyway.
     */
    function DeckTabs({ sessionId }) {
      const [active, setActive] = useState('skills')
      return h('div', { style: S.deckTabs },
        h('div', { role: 'tablist', style: S.segment },
          PANES.map((pane) => {
            const on = active === pane.id
            return h('button', {
              key: pane.id,
              type: 'button',
              role: 'tab',
              'aria-selected': on,
              title: on ? '当前是「' + pane.label + '」页' : '切到「' + pane.label + '」页',
              onClick: () => setActive(pane.id),
              onMouseDown: (event) => { event.currentTarget.style.transform = T.press },
              onMouseUp: (event) => { event.currentTarget.style.transform = '' },
              onMouseLeave: (event) => { event.currentTarget.style.transform = '' },
              style: on ? Object.assign({}, S.segmentItem, S.segmentOn) : S.segmentItem,
            }, pane.label)
          })),
        h('div', { style: S.tabBody },
          active === 'settings'
            ? h(SettingsPane)
            : h(SkillsPane, { sessionId })))
    }

    /** A render fault inside the pane must never blank the whole sidebar. */
    class PaneBoundary extends Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      render() {
        if (this.state.error) {
          return h('div', {
            style: {
              padding: '16px',
              fontSize: T.size.sm,
              lineHeight: 1.6,
              color: 'var(--dsw-alias-state-error-primary)',
            },
          }, '技能台渲染失败：' + String((this.state.error && this.state.error.message) || this.state.error))
        }
        return this.props.children
      }
    }

    function HeaderButton({ openTab, autoOpen }) {
      // Hooks live in a real component, never in the slot renderer itself: a
      // host that calls a renderer as a plain function would break them.
      useEffect(() => {
        if (typeof autoOpen !== 'function') return undefined
        const timer = setTimeout(autoOpen, 400)
        return () => clearTimeout(timer)
      }, [autoOpen])

      return h(TextButton, {
        label: '技能台',
        title: '打开技能台',
        onClick: () => {
          try {
            openTab()
          } catch (error) {
            console.warn('[altria-prompt-deck] openTab 失败', error)
          }
        },
      })
    }

    /**
     * The hidden companion in the composer's left slot. It draws nothing and
     * only parks the handle where a click can find it. The effect — never the
     * render path — does the writing, so a held-back directive can never be
     * flushed mid-render.
     */
    function ComposerBridge({ actions, sessionId }) {
      useEffect(() => {
        if (!actions) return undefined
        composer.actions = actions
        // No session id in these props means "unknown", not "keep the last one":
        // an unknown side must never block a delivery.
        composer.sessionId = typeof sessionId === 'string' ? sessionId : ''
        flushPendingInsert()
        return () => {
          // The conversation went away: drop a handle into a dead composer.
          if (composer.actions === actions) composer.actions = null
        }
      }, [actions, sessionId])
      return null
    }

    /* --------------------------------------------------------------- apply */

    /** Only the first conversation after a load pulls the pane out on its own. */
    let autoOpened = false

    return {
      inject: ['slots', 'remote', 'remote.desktopFiles'],
      apply(ctx) {
        // The host's native desktop opener, parked where the click can reach it.
        // desktopFiles is its own injection key (same mechanism as remote.skills):
        // declaring it here lets apply() read it straight off ctx — the official
        // open-in-app plugin does exactly this with its controller.
        // 每个命名空间是独立 cordis service，键 = 'remote.<namespace>'，
        // 方法直接挂在 service 上（官方 open-in-app inject 'remote.desktopFiles'
        // 拿到的就是它）。读法：ctx.get('remote.desktopFiles')。
        let desktopFiles = null
        try {
          desktopFiles = typeof ctx.get === 'function' ? ctx.get('remote.desktopFiles') : null
          if (!desktopFiles && ctx.remote) {
            // 老 ClientRemote face 兜底：namespaces Map 的 handle.service
            const ns = ctx.remote.namespaces
            if (ns && typeof ns.get === 'function') {
              const handle = ns.get('desktopFiles')
              desktopFiles = handle && handle.service
            }
          }
        } catch (_diagOnly) {}
        // 诊断 v3：把拿到的 service 上的方法名也记下来，看清 open 是不是以别的形态存在。
        let serviceKeys = ''
        try {
          if (desktopFiles) serviceKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(desktopFiles) || desktopFiles).slice(0, 20).join(',')
        } catch (_diagKeys) {}
        window.__deckRemoteDebug = {
          namespaces: window.__deckRemoteDebug ? window.__deckRemoteDebug.namespaces : '',
          hasDesktopFiles: !!desktopFiles,
          serviceKeys,
          openType: desktopFiles ? typeof desktopFiles.open : 'none',
        }
        if (desktopFiles && typeof desktopFiles.open === 'function') {
          desktop.open = (path) => desktopFiles.open({ path, action: 'open' })
        }
        // The tab type: what the right sidebar offers and lists. Registering it
        // is what makes 技能台 an available tab at all.
        ctx.inject(['sidebarRightTabs'], (scope) => {
          const tabs = scope.sidebarRightTabs
            || (typeof scope.get === 'function' ? scope.get('sidebarRightTabs') : undefined)
          if (!tabs || typeof tabs.register !== 'function') return
          scope.effect(() => tabs.register({
            id: TAB_ID,
            kind: KIND,
            title: () => TITLE,
            keepMounted: true,
            priority: 'extension',
            guide: [{
              id: 'open-shelf',
              order: 42,
              title: () => TITLE,
              description: () => '只列这个插件数据目录里的画图技能',
            }],
          }), 'altria-prompt-deck: tab type')

          // The tab body: 技能 (the deck's list) and 设置, both inside this one tab.
          // key ties it to the type registered just above.
          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            order: 42,
            inject: (sessionId) => ({ sid: sessionId }),
          }, (props) => h(PaneBoundary, null, h(DeckTabs, { sessionId: props && props.sid })))), 'altria-prompt-deck: tab body')
        })

        // A header affordance to reopen the pane after it was closed.
        ctx.inject(['sidebarRight'], (scope) => {
          const sidebarRight = scope.sidebarRight
            || (typeof scope.get === 'function' ? scope.get('sidebarRight') : undefined)
          if (!sidebarRight || typeof sidebarRight.openTab !== 'function') return

          const openTab = () => sidebarRight.openTab(KIND)

          // First conversation after the plugin loads: bring the tab out, so it
          // is visible without hunting the right sidebar's + menu. Once per load.
          const autoOpenOnce = () => {
            if (autoOpened) return
            autoOpened = true
            let already = false
            try {
              if (typeof sidebarRight.active === 'function') {
                const current = sidebarRight.active()
                already = Boolean(current && current.kind === KIND)
              }
            } catch {}
            if (already) return
            try {
              sidebarRight.openTab(KIND, { revealIfOpened: true })
            } catch (error) {
              console.warn('[altria-prompt-deck] 自动打开页签失败', error)
            }
          }

          ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'altria-prompt-deck-open',
            order: 20,
          }, (props) => h(HeaderButton, { openTab, autoOpen: autoOpenOnce }))), 'altria-prompt-deck: header button')
        })

        // The composer handle. `inputActions` is a slot prop and nothing else,
        // so this hidden registration is the only way a click can reach the
        // input box. Order 900 keeps it behind whatever really fills the slot.
        ctx.effect(() => {
          if (!ctx.slots
            || typeof ctx.slots.inject !== 'function'
            || typeof ctx.slots.register !== 'function') {
            return () => {}
          }
          return ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
            name: 'conversation.input.left',
            id: 'altria-prompt-deck:composer-bridge',
            order: 900,
          }, (props) => h(ComposerBridge, {
            actions: props && props.inputActions,
            sessionId: props && (props.sessionId || props.sid || (props.session && props.session.id)),
          })))
        }, 'altria-prompt-deck: composer bridge')

        // The settings page — the same deck, a second surface. It is the only
        // place that shows the absolute paths and offers 恢复出厂. Registering it
        // at `settings.plugins.tab` puts it inside DSH's own 设置 → 插件 area.
        ctx.effect(() => {
          if (!ctx.slots
            || typeof ctx.slots.inject !== 'function'
            || typeof ctx.slots.register !== 'function') {
            return () => {}
          }
          return ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
            name: 'settings.plugins.tab',
            id: SETTINGS_ID,
            order: 45,
            label: () => SETTINGS_TITLE,
          }, () => h(PaneBoundary, null, h(SettingsPane))))
        }, 'altria-prompt-deck: settings page')
      },
    }
  },
})
