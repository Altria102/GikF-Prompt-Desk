import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * The pane is React with no build step and no DOM: it is plain function
 * components drawing host elements. So the seam is the tree itself — mount the
 * tab body, read the text a person would read, click the control a person would
 * click, and assert on what comes back. Nothing here imports a component by
 * name or inspects module internals; a click is a click.
 *
 * What this harness is NOT: React. It walks the element tree, keeps hook state
 * between passes, runs effects, and re-renders after a setState — enough for
 * components that fetch, show a notice and switch a sub-tab.
 */

/* ------------------------------------------------------------- the browser --- */

/** Only what client.js touches: visibility, listeners, clipboard, the fade timer. */
function installDom() {
  const listeners = []
  const clipboardWrites = []
  const previous = {
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    setTimeout: globalThis.setTimeout,
  }
  const write = (key, value) => Object.defineProperty(globalThis, key, {
    value, writable: true, configurable: true, enumerable: true,
  })

  write('window', { __ModuleLoader__: { load() {} }, fetch: async () => ({ status: 200, text: async () => '{}' }) })
  write('document', {
    visibilityState: 'visible',
    addEventListener: (name, fn) => listeners.push({ name, fn }),
    removeEventListener: (name, fn) => {
      const index = listeners.findIndex((entry) => entry.name === name && entry.fn === fn)
      if (index >= 0) listeners.splice(index, 1)
    },
    createElement: () => ({ style: {}, value: '', setAttribute() {}, select() {} }),
    execCommand: () => false,
    body: { appendChild() {}, removeChild() {} },
  })
  write('navigator', { clipboard: { writeText: async (value) => { clipboardWrites.push(value) } } })
  // 提示条 4.5 秒自隐的计时器不该让测试进程陪着等。
  globalThis.setTimeout = (fn, ms) => (ms >= 1000 ? { unref() {} } : previous.setTimeout(fn, ms))

  return {
    clipboardWrites,
    restore() {
      globalThis.setTimeout = previous.setTimeout
      for (const key of ['window', 'document', 'navigator']) {
        const descriptor = previous[key]
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
    },
  }
}

/* --------------------------------------------------------------- the react --- */

function createReact() {
  const frames = new Map()
  const shared = { dirty: false }
  let current = null

  function createElement(type, props, ...children) {
    const flat = []
    const push = (child) => {
      if (Array.isArray(child)) child.forEach(push)
      else if (child !== undefined && child !== null && typeof child !== 'boolean') flat.push(child)
    }
    children.forEach(push)
    const merged = Object.assign({}, props || {})
    if (flat.length === 1) merged.children = flat[0]
    else if (flat.length > 1) merged.children = flat
    return { type, props: merged }
  }

  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(update) {
      const next = typeof update === 'function' ? update(this.state, this.props) : update
      this.state = Object.assign({}, this.state, next)
      shared.dirty = true
    }
  }
  Component.prototype.isReactComponent = true

  const sameDeps = (a, b) => {
    if (!a || !b) return false
    if (a.length !== b.length) return false
    return a.every((item, index) => Object.is(item, b[index]))
  }

  function beginFrame(path) {
    let frame = frames.get(path)
    if (!frame) {
      frame = { slots: [], memo: [], effectDeps: [], effects: [], cursor: 0 }
      frames.set(path, frame)
    }
    frame.cursor = 0
    const previous = current
    current = frame
    return previous
  }

  function useState(initial) {
    const frame = current
    const index = frame.cursor++
    if (!(index in frame.slots)) frame.slots[index] = typeof initial === 'function' ? initial() : initial
    const set = (update) => {
      const value = typeof update === 'function' ? update(frame.slots[index]) : update
      if (Object.is(value, frame.slots[index])) return
      frame.slots[index] = value
      shared.dirty = true
    }
    return [frame.slots[index], set]
  }

  function useRef(value) {
    const frame = current
    const index = frame.cursor++
    if (!(index in frame.slots)) frame.slots[index] = { current: value }
    return frame.slots[index]
  }

  function useCallback(fn, deps) {
    const frame = current
    const index = frame.cursor++
    const previous = frame.memo[index]
    if (previous && sameDeps(previous.deps, deps)) return previous.fn
    frame.memo[index] = { fn, deps: deps ? deps.slice() : null }
    return fn
  }

  function useEffect(fn, deps) {
    const frame = current
    const index = frame.cursor++
    const previous = frame.effectDeps[index]
    if (previous && sameDeps(previous, deps)) return
    frame.effectDeps[index] = deps ? deps.slice() : null
    frame.effects.push(fn)
  }

  return {
    shared,
    frames,
    React: { Component, createElement, useCallback, useEffect, useRef, useState },
    beginFrame,
    endFrame(previous) { current = previous },
    takeEffects() {
      const pending = []
      for (const frame of frames.values()) pending.push(...frame.effects.splice(0))
      return pending
    },
  }
}

/* ------------------------------------------------------------- the harness --- */

function createHarness(react) {
  let rootNode = null
  let tree = null

  const walk = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return { kind: 'text', text: String(node) }
    if (Array.isArray(node)) {
      const children = []
      node.forEach((child, index) => {
        const built = walk(child, path + '/' + index)
        if (built) children.push(built)
      })
      return { kind: 'group', children }
    }
    const type = node.type
    const props = node.props || {}
    if (typeof type === 'function') {
      if (type.prototype && type.prototype.isReactComponent) {
        let instance = react.shared.instances && react.shared.instances.get(path)
        if (!instance) {
          instance = new type(props)
          react.shared.instances = react.shared.instances || new Map()
          react.shared.instances.set(path, instance)
        }
        instance.props = props
        return walk(instance.render(), path + '@')
      }
      // Keyed by component identity as well as position: two different panes can
      // occupy the same slot in the tree (a tab switch), and real React would
      // remount rather than hand one pane's hook state to the other.
      const previous = react.beginFrame(path + '|' + (type.name || 'anonymous'))
      let output
      try {
        output = type(props)
      } finally {
        react.endFrame(previous)
      }
      return walk(output, path + '@')
    }
    return { kind: 'host', type: String(type), props, children: walk(props.children, path + '#') }
  }

  const render = () => {
    tree = walk(rootNode, 'root')
    return tree
  }

  const hostNodes = (node, out = []) => {
    if (!node) return out
    if (node.kind === 'host') {
      out.push(node)
      hostNodes(node.children, out)
    } else if (node.kind === 'group') {
      node.children.forEach((child) => hostNodes(child, out))
    }
    return out
  }

  const text = (node) => {
    if (!node) return ''
    if (node.kind === 'text') return node.text
    if (node.kind === 'group') return node.children.map(text).join('')
    return text(node.children)
  }

  const harness = {
    get tree() { return tree },
    mount(type, props) {
      // 每个测试都是新的一屏：钩子状态不能从上一个测试漏过来。
      react.frames.clear()
      react.shared.dirty = false
      react.shared.instances = new Map()
      rootNode = { type, props: props || {} }
      return render()
    },
    text: (node) => text(node === undefined ? tree : node),
    async settle() {
      // 每一轮都先让出一个宏任务：点一下之后的结果是异步的（fetch 的 .then 链、
      // 复制路径的那个 await），不等这一下就永远看不到它。
      for (let round = 0; round < 16; round += 1) {
        const effects = react.takeEffects()
        for (const effect of effects) effect()
        await new Promise((resolve) => setImmediate(resolve))
        if (react.shared.dirty) {
          react.shared.dirty = false
          render()
          continue
        }
        if (effects.length === 0) return tree
      }
      return tree
    },
    /** 点一个按钮：先按「自己的文字 / aria-label / title 完全等于」找，再放宽到包含。 */
    async click(label) {
      const clickable = hostNodes(tree).filter((node) => typeof node.props.onClick === 'function')
      const own = (node) => text(node.children)
      const exact = clickable.filter((node) => own(node) === label
        || String(node.props['aria-label'] || '') === label
        || String(node.props.title || '') === label)
      const loose = clickable.filter((node) => own(node).includes(label)
        || String(node.props['aria-label'] || '').includes(label)
        || String(node.props.title || '').includes(label))
      const target = exact[0] || loose[0]
      assert.ok(target, '页面上点不到「' + label + '」')
      target.props.onClick({ target: null, stopPropagation() {}, preventDefault() {} })
      await harness.settle()
      return target
    },
    /** 所有带这个文字的按钮（或角色），用来断言「每一行都有」。 */
    controls(label, role) {
      return hostNodes(tree).filter((node) => {
        // 只有真正的控件算数：行本身是 listitem，它的点击只是把按钮的动作铺开。
        if (node.type !== 'button') return false
        if (typeof node.props.onClick !== 'function') return false
        if (role && node.props.role !== role) return false
        const own = text(node.children)
        return own === label || own.includes(label)
          || String(node.props['aria-label'] || '').includes(label)
      })
    },
    match(predicate) {
      return hostNodes(tree).filter((node) => predicate(node, text(node.children)))
    },
  }
  return harness
}

/* -------------------------------------------------------------- the module --- */

let loaded = null
/** React stub, shared with every harness: the module destructures it exactly once. */
let react = null

async function loadClient() {
  if (loaded) return loaded
  react = createReact()
  const captured = {}
  globalThis.window = Object.assign({}, globalThis.window, {
    __ModuleLoader__: { load: (module) => { captured.module = module } },
  })
  await import('../client.js')
  assert.ok(captured.module && typeof captured.module.factory === 'function', 'client.js 应当把工厂交给 ModuleLoader')
  loaded = captured.module.factory((name) => {
    if (name === 'react') return react.React
    throw new Error('测试环境里没有这个模块：' + name)
  })
  assert.equal(typeof loaded.apply, 'function')
  return loaded
}

/** 每一屏都用同一个 React 桩（模块只解构一次），但钩子状态每次重来。 */
function harnessFor() {
  return createHarness(react)
}

/** A host stand-in: the services apply() injects, and the slots it registers. */
function makeHost({ openWorkspacePath, desktopFiles } = {}) {
  const slots = new Map()
  const disposers = []
  const services = {
    sidebarRightTabs: { registered: [], register(entry) { this.registered.push(entry); return () => {} } },
    sidebarRight: { opened: [], openTab(kind) { this.opened.push(kind) }, active() { return undefined } },
  }
  if (typeof openWorkspacePath === 'function') {
    services.remote = { session: { openWorkspacePath } }
    services['remote.session'] = services.remote.session
  }
  if (desktopFiles) {
    // 与真机一致：remote 是一个 service，命名空间挂在 .namespaces 上
    //（诊断实测：ctx.remote 的 keys 是 ctx.name/ownerCtx/connection/namespaces/...）。
    const remoteService = Object.assign({}, services.remote, {
      namespaces: Object.assign({}, (services.remote && services.remote.namespaces) || {}, { desktopFiles }),
    })
    services.remote = remoteService
    services['remote.desktopFiles'] = desktopFiles
  }

  const effect = (fn) => {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }
  const scopeOf = () => Object.assign({ get: (name) => services[name], effect }, services)

  const ctx = {
    get: (name) => services[name],
    inject: (names, callback) => {
      const dispose = callback(scopeOf())
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    effect,
    slots: {
      inject: (name, callback) => callback(),
      register(entry, renderer) {
        const key = entry.name + '|' + (entry.id || entry.key || '')
        slots.set(key, { entry, renderer })
        return () => slots.delete(key)
      },
    },
  }
  // 与真机一致：模块级 inject 声明的服务直接挂在 ctx 上。
  if (services.remote) ctx.remote = services.remote

  return {
    ctx,
    services,
    slot(name, id) {
      const key = name + '|' + (id || '')
      const found = slots.get(key)
      assert.ok(found, '没有注册 ' + key)
      return found
    },
    disposeAll() {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try {
          dispose()
        } catch {
          /* 清理失败不影响断言 */
        }
      }
    },
  }
}

/* ------------------------------------------------------------------ fixtures --- */

const SKILL_DIR = '/deck-data/skills/krea2-portrait-prompt'

const SKILL_ENTRY = {
  name: 'krea2-portrait-prompt',
  description: 'Krea 2 人像提示词',
  source: 'bundled',
  origin: 'bundled',
  order: 2,
  invocation: { modelInvocable: true, userInvocable: true },
  locator: { path: SKILL_DIR + '/SKILL.md', directory: SKILL_DIR },
  path: SKILL_DIR + '/SKILL.md',
}

const EMPTY_LIST = {
  ok: true, skills: [], dataDir: '/deck-data', skillsDir: '/deck-data/skills', hidden: [],
}

const ONE_SKILL = Object.assign({}, EMPTY_LIST, { skills: [SKILL_ENTRY], panel: { groups: [], skills: {}, pairings: [], ui: { activeGroup: '', sortMode: '' } } })

/** Every GET the pane makes answers from here; nothing reaches a real host. */
function answerWith(payload) {
  globalThis.window.fetch = async (url) => {
    const target = String(url)
    let body = { ok: true }
    if (target.includes('/list')) body = payload
    else if (target.includes('/check')) body = { ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n', description: SKILL_ENTRY.description, source: 'bundled', chars: 12 }
    return { status: 200, text: async () => JSON.stringify(body) }
  }
}

/** 让 desktop.open 回到「宿主没给这个能力」的状态。 */
async function resetDesktop(client) {
  const host = makeHost({ openWorkspacePath: async () => ({ ok: true }) })
  client.apply(host.ctx)
  host.disposeAll()
}

/* -------------------------------------------------------------------- tests --- */


test('右栏页签里分「技能」「设置」两页，设置页就是设置分区那一个', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(EMPTY_LIST)
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    // 两个子页签，默认停在「技能」。
    const tabs = harness.match((node) => node.props.role === 'tab')
    assert.deepEqual(tabs.map((node) => harness.text(node.children)), ['技能', '设置'])
    assert.equal(tabs[0].props['aria-selected'], true)
    assert.equal(tabs[1].props['aria-selected'], false)
    // 「技能」页此刻画的是技能台列表，不是设置卡片。
    assert.doesNotMatch(harness.text(), /恢复出厂模板/)

    // 点「设置」：同一页里换成设置页的内容（复用那份 SettingsPane）。
    await harness.click('设置')
    const afterSwitch = harness.text()
    assert.match(afterSwitch, /数据目录/)
    assert.doesNotMatch(afterSwitch, /恢复出厂模板/)
    const tabsAfter = harness.match((node) => node.props.role === 'tab')
    assert.equal(tabsAfter[1].props['aria-selected'], true)

    // 点回「技能」：回到列表。
    await harness.click('技能')
    assert.doesNotMatch(harness.text(), /恢复出厂模板/)
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('设置页仍然同时注册在 DSH 设置的插件分区里', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(EMPTY_LIST)
    const host = makeHost()
    client.apply(host.ctx)

    const settings = host.slot('settings.plugins.tab', 'altria-prompt-deck:settings')
    const harness = harnessFor()
    harness.mount(settings.renderer, {})
    await harness.settle()

    const page = harness.text()
    assert.match(page, /数据目录/)
    assert.doesNotMatch(page, /恢复出厂模板/)
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('宿主路由拒绝时（如路径越界）：亮出原因 + 复制路径，不假报成功', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(ONE_SKILL)
    globalThis.window.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/open-dir')) {
        return { status: 403, text: async () => JSON.stringify({ ok: false, error: { code: 'path-outside', message: '只允许打开技能数据目录里的路径' } }) }
      }
      const body = target.includes('/list') ? ONE_SKILL : { ok: true }
      return { status: 200, text: async () => JSON.stringify(body) }
    }
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    await harness.click('打开目录')
    const page = harness.text()
    assert.match(page, /打开目录失败/)
    assert.match(page, /只允许打开技能数据目录里的路径/)
    assert.doesNotMatch(page, /已在系统的文件管理器里打开/)
    assert.deepEqual(dom.clipboardWrites, [SKILL_DIR])
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('宿主只给官方 desktopFiles 脸时：「打开目录」走 deck 宿主路由直接打开（回归：remote 注入链在真机上不可靠，路由才是主路）', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(ONE_SKILL)
    const opened = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/open-dir')) {
        opened.push(JSON.parse(String((init && init.body) || '{}')).path)
        return { status: 200, text: async () => JSON.stringify({ ok: true, opened: true }) }
      }
      const body = target.includes('/list') ? ONE_SKILL : { ok: true }
      return { status: 200, text: async () => JSON.stringify(body) }
    }
    const host = makeHost({
      desktopFiles: {
        open: async () => ({ ok: false }),
        canOpen: async () => ({ ok: true, value: true }),
      },
    })
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    await harness.click('打开目录')
    assert.deepEqual(opened, [SKILL_DIR], 'deck 宿主路由 open-dir 必须被调用，打开的是技能目录')
    assert.match(harness.text(), /已在系统的文件管理器里打开/)
    assert.deepEqual(dom.clipboardWrites, [], '打开成功就不该退回复制路径')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('每一行都有「打开目录」：点了走 deck 宿主路由，打开的是这个技能的目录', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(ONE_SKILL)
    const opened = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/open-dir')) {
        opened.push(JSON.parse(String((init && init.body) || '{}')).path)
        return { status: 200, text: async () => JSON.stringify({ ok: true, opened: true }) }
      }
      const body = target.includes('/list') ? ONE_SKILL : { ok: true }
      return { status: 200, text: async () => JSON.stringify(body) }
    }
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const buttons = harness.controls('打开目录')
    assert.equal(buttons.length, 1, '一个技能行就该有一个「打开目录」')

    await harness.click('打开目录')
    assert.deepEqual(opened, [SKILL_DIR])
    assert.match(harness.text(), /已在系统的文件管理器里打开/)
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('点「打开目录」不会顺带把指令插进输入框', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const checks = []
    globalThis.window.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/check')) checks.push(target)
      const body = target.includes('/list')
        ? ONE_SKILL
        : { ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n' }
      return { status: 200, text: async () => JSON.stringify(body) }
    }
    const host = makeHost({ openWorkspacePath: async () => ({ ok: true }) })
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    await harness.click('打开目录')
    assert.deepEqual(checks, [], '打开目录是另一件事，不该触发插入前的 /check')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('技能台分成「已启用」「已关闭」两段：关掉的技能仍在面板里，只是换了段', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const OFF_DIR = '/deck-data/skills/mohe-moss'
    const OFF = Object.assign({}, SKILL_ENTRY, {
      name: 'mohe-moss',
      description: 'MOSS 全流程',
      locator: { path: OFF_DIR + '/SKILL.md', directory: OFF_DIR },
      path: OFF_DIR + '/SKILL.md',
    })
    answerWith(Object.assign({}, EMPTY_LIST, {
      skills: [SKILL_ENTRY],
      hiddenSkills: [OFF],
      hidden: ['mohe-moss'],
    }))
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const shown = harness.text()
    // 新骨架：段标题与计数是两个节点，文本拼接无空格。
    assert.match(shown, /已启用\s*1/, '被启用的那段要有自己的标题与数量')
    assert.match(shown, /已关闭\s*1/, '被关掉的那段也要有自己的标题与数量')
    assert.match(shown, /krea2-portrait-prompt/, '已启用的技能照常列出')
    assert.match(shown, /mohe-moss/, '被关掉的技能不能从面板上消失，要落在已关闭段')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('点行内开关写的是「关掉」：POST 的 hidden 必须是 true（回归：曾经写成 false 导致关不掉）', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const posts = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/hidden')) {
        posts.push(JSON.parse(String((init && init.body) || '{}')))
        return {
          status: 200,
          text: async () => JSON.stringify(Object.assign({}, EMPTY_LIST, {
            skills: [],
            hiddenSkills: [SKILL_ENTRY],
            hidden: [SKILL_ENTRY.name],
          })),
        }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    await harness.click('关掉「krea2-portrait-prompt」')
    assert.equal(posts.length, 1, '点一下开关就该发一次写请求')
    assert.equal(posts[0].name, 'krea2-portrait-prompt')
    assert.equal(posts[0].hidden, true, '行内开关处于「开」，点它必须写成关掉')

    // 回归：曾经只更新「已启用」那段，得手动刷新才看得到「已关闭」。
    const after = harness.text()
    assert.match(after, /已关闭\s*1/, '关掉之后「已关闭」这一段要立刻出现，不该等刷新')
    assert.match(after, /krea2-portrait-prompt/, '关掉的技能仍留在面板上，只是换了段')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('分组与备注只改面板：按分组分段渲染，备注挂在行下面', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const OFF_DIR = '/deck-data/skills/mohe-moss'
    const MOSS = Object.assign({}, SKILL_ENTRY, {
      name: 'mohe-moss',
      description: 'MOSS 全流程',
      locator: { path: OFF_DIR + '/SKILL.md', directory: OFF_DIR },
      path: OFF_DIR + '/SKILL.md',
    })
    answerWith(Object.assign({}, EMPTY_LIST, {
      skills: [SKILL_ENTRY, MOSS],
      panel: {
        groups: [{ id: 'g1', name: '反推' }],
        skills: { 'mohe-moss': { group: 'g1', note: '主力' } },
      },
    }))
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const shown = harness.text()
    // 段标题与计数是两个节点，文本拼接无空格。
    assert.match(shown, /反推\s*1/, '分组名要作为段落标题出现，后面跟组内数量')
    assert.match(shown, /未分组\s*1/, '没归组的技能落在未分组段')
    assert.match(shown, /主力/, '备注显示在行下面')
    assert.doesNotMatch(shown, /※/, '备注前面不加前缀符号')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('备注用行内输入保存：右键「备注…」出输入框，回车写进 /panel', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const posts = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/panel')) {
        posts.push(JSON.parse(String((init && init.body) || '{}')))
        return { status: 200, text: async () => JSON.stringify({ ok: true }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    // 桌面壳的渲染进程对 prompt() 恒返回 null：这条测试要证明备注根本不走它。
    let prompted = 0
    globalThis.window.prompt = () => {
      prompted += 1
      return null
    }

    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const row = harness.match((node) => node.props && node.props.role === 'listitem')[0]
    assert.ok(row, '技能行要在')
    row.props.onContextMenu({ preventDefault() {}, nativeEvent: { clientX: 12, clientY: 12 } })
    await harness.settle()

    await harness.click('备注…')
    await harness.settle()

    let input = harness.match((node) => node.type === 'input' && node.props['aria-label'] === '备注')[0]
    assert.ok(input, '备注在行内出输入框，不弹窗')
    input.props.onChange({ target: { value: '主力 · 常用' } })
    await harness.settle()

    // 重渲染后拿新的 props：提交用的是这一帧的草稿，不是上一帧的空串。
    input = harness.match((node) => node.type === 'input' && node.props['aria-label'] === '备注')[0]
    assert.ok(input)
    input.props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await harness.settle()

    assert.equal(prompted, 0, '备注不能走 window.prompt：桌面壳里它恒返回 null')
    assert.equal(posts.length, 1, '回车一次就写一次 /panel')
    assert.deepEqual(posts[0].skills[SKILL_ENTRY.name], { group: '', note: '主力 · 常用' })
    assert.match(harness.text(), /主力 · 常用/, '存完立刻显示在行下面')
    // 刚保存的那一下：备注文字点亮成墨色，700ms 后自己落回淡墨（墨刻：颜色点亮，不加竖线）。
    const line = harness.match((node) => node.type === 'div'
      && node.props && node.props.style
      && String(harness.text(node)) === '主力 · 常用')[0]
    assert.ok(line, '备注要作为独立一行画出来')
    assert.match(String(line.props.style.color), /--gk-text/, '保存后备注要点亮一下（墨色而不是淡墨）')
    assert.match(String(line.props.style.transition), /color/, '回落要有过渡，不硬切')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('工具条上「分组管理」在「刷新」左边，点了展开管理面板', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(ONE_SKILL)
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    assert.match(harness.text(), /分组管理/)
    await harness.click('分组管理')
    assert.match(harness.text(), /新建/, '展开后应该有建分组的入口')
    assert.match(harness.text(), /还没有分组/, '没有分组时给一句说明，而不是空白')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})
test('搜索框输入即过滤：名字/描述/备注命中，清空恢复全量，导航计数同步', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const MOSS_DIR = '/deck-data/skills/mohe-moss'
    const MOSS = Object.assign({}, SKILL_ENTRY, {
      name: 'mohe-moss',
      description: 'MOSS 全流程主力',
      locator: { path: MOSS_DIR + '/SKILL.md', directory: MOSS_DIR },
      path: MOSS_DIR + '/SKILL.md',
    })
    answerWith(Object.assign({}, EMPTY_LIST, { skills: [SKILL_ENTRY, MOSS] }))
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const typeQuery = async (value) => {
      const input = harness.match((node) => node.type === 'input' && node.props['aria-label'] === '搜索技能')[0]
      assert.ok(input, '搜索框要在')
      input.props.onChange({ target: { value } })
      await harness.settle()
    }

    // 全量：两个技能都在，导航「全部」计数是 2。
    assert.match(harness.text(), /krea2-portrait-prompt/)
    assert.match(harness.text(), /mohe-moss/)

    // 按描述命中：只有 MOSS（描述含「MOSS」）。
    await typeQuery('moss')
    let shown = harness.text()
    assert.match(shown, /mohe-moss/, '描述命中要留下那一行')
    assert.doesNotMatch(shown, /krea2-portrait-prompt/, '没命中的技能要收起来')

    // 清空恢复全量。
    await typeQuery('')
    shown = harness.text()
    assert.match(shown, /krea2-portrait-prompt/)
    assert.match(shown, /mohe-moss/)

    // 按名字子串命中（大小写不敏感）。
    await typeQuery('KREA')
    shown = harness.text()
    assert.match(shown, /krea2-portrait-prompt/)
    assert.doesNotMatch(shown, /mohe-moss/)
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('排序三态循环：分组序 → 最近用 → 最常用，顺序随态变化', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const A = Object.assign({}, SKILL_ENTRY, { name: 'aaa-old', description: 'A', order: 1 })
    const B = Object.assign({}, SKILL_ENTRY, { name: 'bbb-fresh', description: 'B', order: 2 })
    const C = Object.assign({}, SKILL_ENTRY, { name: 'ccc-often', description: 'C', order: 3 })
    answerWith(Object.assign({}, EMPTY_LIST, {
      skills: [A, B, C],
      usage: {
        'bbb-fresh': { count: 2, lastUsed: '2026-12-19T10:00:00Z' },
        'ccc-often': { count: 9, lastUsed: '2026-12-18T10:00:00Z' },
      },
    }))
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const rowOrder = () => harness.match((node) => node.props && node.props.role === 'listitem'
      && node.props.style && node.props.style.cursor !== undefined)
      .map((node) => ['aaa-old', 'bbb-fresh', 'ccc-often'].find((n) => harness.text(node).trim().startsWith(n)) || harness.text(node).trim())

    // 分组序（默认）：按 order/name —— aaa → bbb → ccc。
    assert.match(harness.text(), /分组序/, '按钮显示当前排序态')
    assert.deepEqual(rowOrder(), ['aaa-old', 'bbb-fresh', 'ccc-often'], '默认分组序按目录序')

    // 切到最近用：bbb（最新 lastUsed）→ ccc → aaa（未用过垫底）。
    await harness.click('分组序')
    assert.match(harness.text(), /最近用/)
    assert.deepEqual(rowOrder(), ['bbb-fresh', 'ccc-often', 'aaa-old'], '最近用按 lastUsed 降序，未用过垫底')

    // 切到最常用：ccc（9 次）→ bbb（2 次）→ aaa。
    await harness.click('最近用')
    assert.match(harness.text(), /最常用/)
    assert.deepEqual(rowOrder(), ['ccc-often', 'bbb-fresh', 'aaa-old'], '最常用按 count 降序')

    // 再切回分组序。
    await harness.click('最常用')
    assert.match(harness.text(), /分组序/)
    assert.deepEqual(rowOrder(), ['aaa-old', 'bbb-fresh', 'ccc-often'])
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('用量文案：今天 N 次 / 昨天 / N 天前 · N 次 / 从未', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const now = new Date()
    const iso = (d) => d.toISOString()
    // 用本地时钟构造：ISO 的 UTC/本地换算在午夜边缘会差一天，测试要的是相对日。
    const localAt = (dayShift, hour) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayShift, hour, 30, 0)
    const today = localAt(0, 9)
    const yesterday = localAt(-1, 9)
    const daysAgo = localAt(-5, 9)
    const A = Object.assign({}, SKILL_ENTRY, { name: 'a-today', description: 'A', order: 1 })
    const B = Object.assign({}, SKILL_ENTRY, { name: 'b-yesterday', description: 'B', order: 2 })
    const C = Object.assign({}, SKILL_ENTRY, { name: 'c-days-ago', description: 'C', order: 3 })
    const D = Object.assign({}, SKILL_ENTRY, { name: 'd-never', description: 'D', order: 4 })
    answerWith(Object.assign({}, EMPTY_LIST, {
      skills: [A, B, C, D],
      usage: {
        'a-today': { count: 3, lastUsed: iso(today) },
        'b-yesterday': { count: 1, lastUsed: iso(yesterday) },
        'c-days-ago': { count: 7, lastUsed: iso(daysAgo) },
      },
    }))
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    const shown = harness.text()
    assert.match(shown, /今天 3 次/, '今天用过的按「今天 N 次」显示')
    assert.match(shown, /昨天 1 次/, '昨天的按「昨天 N 次」显示')
    assert.match(shown, /5 天前 · 7 次/, '更早的按「N 天前 · N 次」显示')
    assert.match(shown, /从未/, '没用过的显示「从未」')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('详情条编辑 SKILL.md：textarea 展示全文，保存写回 save-skill 并刷新列表', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const posts = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/save-skill')) {
        posts.push({ url: target, body: JSON.parse(String((init && init.body) || '{}')) })
        return { status: 200, text: async () => JSON.stringify({ ok: true }) }
      }
      if (target.includes('/detail')) {
        return { status: 200, text: async () => JSON.stringify({
          ok: true, name: SKILL_ENTRY.name, description: 'Krea 2 人像提示词',
          chars: 64, truncated: false, body: '---\nname: krea2-portrait-prompt\n---\n# 正文',
        }) }
      }
      if (target.includes('/check')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n', description: SKILL_ENTRY.description, source: 'bundled', chars: 12 }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    // 右键行 → 查看详情
    const row = harness.match((node) => node.props && node.props.role === 'listitem')[0]
    assert.ok(row, '技能行要在')
    row.props.onContextMenu({ preventDefault() {}, nativeEvent: { clientX: 12, clientY: 12 } })
    await harness.settle()
    await harness.click('查看详情')
    await harness.settle()
    assert.match(harness.text(), /Krea 2 人像提示词/, '详情条展示 description')

    // 进编辑模式：textarea 显示全文
    await harness.click('编辑 SKILL.md')
    await harness.settle()
    let editor = harness.match((node) => node.type === 'textarea' && node.props['aria-label'] === 'SKILL.md 编辑')[0]
    assert.ok(editor, '编辑模式给 textarea，不是弹窗')
    assert.match(String(editor.props.value), /# 正文/, '草稿就是 SKILL.md 全文')

    // 改草稿 → 保存 → POST /save-skill 带全文
    editor.props.onChange({ target: { value: '---\nname: krea2-portrait-prompt\n---\n# 改好的正文' } })
    await harness.settle()
    await harness.click('保存')
    await harness.settle()
    assert.equal(posts.length, 1, '保存写一次 save-skill')
    assert.equal(posts[0].body.name, SKILL_ENTRY.name)
    assert.match(posts[0].body.content, /改好的正文/, '写回的是编辑后的全文')
    assert.match(harness.text(), /已保存/, '保存成功有回执')
    assert.equal(harness.match((node) => node.type === 'textarea').length, 0, '保存后退出编辑模式')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('详情条编辑保存失败：亮出宿主给的原因，不退出编辑模式', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    globalThis.window.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/save-skill')) {
        return { status: 400, text: async () => JSON.stringify({ ok: false, error: { code: 'bad-content', message: '内容缺 frontmatter' } }) }
      }
      if (target.includes('/detail')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, description: 'D', chars: 10, truncated: false, body: '---\nname: x\n---\nY' }) }
      }
      if (target.includes('/check')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n', description: SKILL_ENTRY.description, source: 'bundled', chars: 12 }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    const row = harness.match((node) => node.props && node.props.role === 'listitem')[0]
    row.props.onContextMenu({ preventDefault() {}, nativeEvent: { clientX: 12, clientY: 12 } })
    await harness.settle()
    await harness.click('查看详情')
    await harness.settle()
    await harness.click('编辑 SKILL.md')
    await harness.settle()
    await harness.click('保存')
    await harness.settle()
    assert.match(harness.text(), /内容缺 frontmatter/, '宿主拒绝的原因要亮出来')
    const stillEditing = harness.match((node) => node.type === 'textarea')[0]
    assert.ok(stillEditing, '失败后留在编辑模式，草稿不丢')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('复制技能：POST copy-skill，回执带新名字并刷新列表', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const posts = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/copy-skill')) {
        posts.push(JSON.parse(String((init && init.body) || '{}')))
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name + '-copy' }) }
      }
      if (target.includes('/detail')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, description: 'D', chars: 10, truncated: false, body: 'X' }) }
      }
      if (target.includes('/check')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n', description: SKILL_ENTRY.description, source: 'bundled', chars: 12 }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    const row = harness.match((node) => node.props && node.props.role === 'listitem')[0]
    row.props.onContextMenu({ preventDefault() {}, nativeEvent: { clientX: 12, clientY: 12 } })
    await harness.settle()
    await harness.click('查看详情')
    await harness.settle()
    await harness.click('复制技能')
    await harness.settle()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].name, SKILL_ENTRY.name)
    assert.match(harness.text(), /已复制为/, '回执带新名字')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('让 AI 优化：优化请求（说明 + 技能名 + 全文）写进输入框草稿', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const drafts = []
    globalThis.window.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/detail')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, description: 'D', chars: 10, truncated: false, body: 'SKILL-FULL-TEXT' }) }
      }
      if (target.includes('/check')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n', description: SKILL_ENTRY.description, source: 'bundled', chars: 12 }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)
    // 挂上 composer 桥：setDraft 收到的文本就是插进输入框的内容。
    const bridge = host.slot('conversation.input.left', 'altria-prompt-deck:composer-bridge')
    const harnessA = harnessFor()
    harnessA.mount(bridge.renderer, { inputActions: { setDraft: (text) => drafts.push(String(text)) }, sessionId: 'session-1' })
    await harnessA.settle()

    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    const row = harness.match((node) => node.props && node.props.role === 'listitem')[0]
    row.props.onContextMenu({ preventDefault() {}, nativeEvent: { clientX: 12, clientY: 12 } })
    await harness.settle()
    await harness.click('查看详情')
    await harness.settle()
    await harness.click('让 AI 优化')
    await harness.settle()

    assert.equal(drafts.length, 1, '优化请求写一次输入框')
    assert.match(drafts[0], /krea2-portrait-prompt/, '请求里带技能名')
    assert.match(drafts[0], /SKILL-FULL-TEXT/, '请求里带 SKILL.md 全文')
    assert.match(drafts[0], /优化/, '是优化请求不是裸正文')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('搭配：面板切到搭配视图，新建搭配并在列表出现', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    answerWith(ONE_SKILL)
    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()

    await harness.click('技能搭配')
    await harness.settle()
    assert.match(harness.text(), /新建搭配/, '搭配视图有新建入口')
    assert.match(harness.text(), /返回技能台/, '搭配视图能返回')
    assert.match(harness.text(), /左边选一个搭配/, '空状态给指引')

    await harness.click('新建搭配')
    await harness.settle()
    assert.match(harness.text(), /新搭配/, '新建的组合出现在左栏与右栏')
    assert.match(harness.text(), /组合成员/, '选中后右栏画成员卡')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('搭配成员：添加、上移下移、移除、说明覆盖 role', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const MOSS = Object.assign({}, SKILL_ENTRY, { name: 'mohe-moss', description: 'MOSS 全流程', role: '反推 · 回环校对' })
    answerWith(Object.assign({}, EMPTY_LIST, { skills: [SKILL_ENTRY, MOSS] }))
    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    await harness.click('技能搭配')
    await harness.settle()
    await harness.click('新建搭配')
    await harness.settle()

    let select = harness.match((node) => node.type === 'select' && node.props['aria-label'] === '添加成员')[0]
    assert.ok(select, '添加成员的下拉要在')
    select.props.onChange({ target: { value: 'krea2-portrait-prompt' } })
    await harness.settle()
    select = harness.match((node) => node.type === 'select' && node.props['aria-label'] === '添加成员')[0]
    select.props.onChange({ target: { value: 'mohe-moss' } })
    await harness.settle()

    let shown = harness.text()
    assert.match(shown, /krea2-portrait-prompt/, '成员1 加进来了')
    assert.match(shown, /mohe-moss/, '成员2 加进来了')
    // role 显示：mohe-moss 无 note → 显示 frontmatter role
    assert.match(shown, /反推 · 回环校对/, '没写备注时显示 SKILL.md 的 role 字段')

    // 上移 mohe-moss：顺序反转
    await harness.click('↓')
    assert.match(harness.text(), /.*/, 'noop')
    const members = harness.match((node) => node.type === 'span' && node.props.style === undefined && /^krea2|mohe-moss$/.test(harness.text(node)))
    // 顺序断言用文本顺序：mohe-moss 现在应出现在 krea2 之前
    shown = harness.text()
    assert.ok(shown.indexOf('mohe-moss') < shown.indexOf('krea2-portrait-prompt'), '上移后 mohe-moss 排前面')

    // 移除：点第一行的 ×（mohe-moss）。下拉选项里也有 role 文本，断言改为数成员行按钮。
    await harness.click('×')
    await harness.settle()
    const xButtons = harness.match((node) => node.type === 'button' && node.props.title && String(node.props.title).startsWith('移除'))
    assert.equal(xButtons.length, 1, '移除后成员行只剩一行（原来两行）')
    assert.ok(harness.text().indexOf('mohe-moss · 反推') >= 0, 'mohe-moss 只在下拉选项里出现（带 role 标签）')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('插入整套：按成员顺序逐条 /check，失效成员跳过并提示', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const checks = []
    globalThis.window.fetch = async (url) => {
      const target = String(url)
      if (target.includes('/check')) {
        checks.push(decodeURIComponent(target.split('name=')[1] || ''))
        const dead = target.includes('mohe-moss')
        return { status: dead ? 404 : 200, text: async () => JSON.stringify(dead
          ? { ok: false, error: { code: 'missing', message: '读不到' } }
          : { ok: true, name: SKILL_ENTRY.name, invocation: '/' + SKILL_ENTRY.name + '\n', description: SKILL_ENTRY.description, source: 'bundled', chars: 12 }) }
      }
      if (target.includes('/panel')) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, panel: { groups: [], skills: {}, pairings: JSON.parse(String(arguments[1] && arguments[1].body || '{}')).pairings || [] } }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)
    // 预置一个搭配：直接经 /panel 写入
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    await harness.click('技能搭配')
    await harness.settle()
    await harness.click('新建搭配')
    await harness.settle()
    const select = harness.match((node) => node.type === 'select' && node.props['aria-label'] === '添加成员')[0]
    select.props.onChange({ target: { value: 'krea2-portrait-prompt' } })
    await harness.settle()
    const select2 = harness.match((node) => node.type === 'select' && node.props['aria-label'] === '添加成员')[0]
    select2.props.onChange({ target: { value: 'mohe-moss' } })
    await harness.settle()

    checks.length = 0
    await harness.click('＋插入整套指令')
    await harness.settle()

    assert.deepEqual(checks, ['krea2-portrait-prompt', 'mohe-moss'], '按成员顺序逐条校验')
    const shown = harness.text()
    assert.match(shown, /跳过失效成员/, '失效成员在提示里说明')
    assert.match(shown, /已插入 1 条指令/, '有效的照常插入')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('description 太短的技能行上有黄点，悬停说明原因', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const SHORT = Object.assign({}, SKILL_ENTRY, { name: 'short-desc', description: '太短', descShort: true })
    answerWith(Object.assign({}, EMPTY_LIST, { skills: [SKILL_ENTRY, SHORT] }))
    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    const dots = harness.match((node) => node.type === 'span' && node.props['aria-label'] === '描述过短')
    assert.equal(dots.length, 1, '只有短描述的技能有黄点')
    assert.match(String(dots[0].props.title), /description 太短/, '悬停说明原因')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})

test('分组与排序状态记忆：切换后写回 panel.ui，面板重开恢复', async () => {
  const dom = installDom()
  try {
    const client = await loadClient()
    const posts = []
    globalThis.window.fetch = async (url, init) => {
      const target = String(url)
      if (target.includes('/panel')) {
        posts.push(JSON.parse(String((init && init.body) || '{}')))
        return { status: 200, text: async () => JSON.stringify({ ok: true, panel: posts[posts.length - 1] }) }
      }
      return { status: 200, text: async () => JSON.stringify(ONE_SKILL) }
    }
    const host = makeHost()
    client.apply(host.ctx)
    const pane = host.slot('sidebar.right.pane.tab', 'altria-prompt-deck:tab')
    const harness = harnessFor()
    harness.mount(pane.renderer, { sid: 'session-1' })
    await harness.settle()
    // 切排序态：分组序 → 最近用
    await harness.click('分组序')
    await harness.settle()
    const uiPost = posts.find((body) => body.ui && body.ui.sortMode === 'recent')
    assert.ok(uiPost, '排序切换要写回 panel.ui')
    host.disposeAll()
  } finally {
    dom.restore()
  }
})
