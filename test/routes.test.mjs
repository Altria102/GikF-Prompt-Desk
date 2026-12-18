import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHECK_PATH, DETAIL_PATH, HIDDEN_PATH, LIST_PATH, OPEN_DIR_PATH, PANEL_PATH, RESTORE_PATH, applyWebRoutes } from '../routes.js'
import { createDeck } from '../deck.js'

/**
 * Route-level seam only: the deck is stubbed, the webServer is stubbed, and the
 * handler is driven directly with a fake req/res. Nothing here reaches into
 * how the payload is assembled.
 */

/** A throwaway data root; nothing is hard-coded. */
async function makeRoot() {
  return mkdtemp(join(tmpdir(), 'altria-prompt-deck-routes-'))
}

/** A stub webServer that records every registration it is handed. */
function makeHost() {
  const routes = new Map()
  const webServer = {
    register(entry) {
      routes.set(entry.path, entry)
      return () => routes.delete(entry.path)
    },
  }
  const scope = {
    webServer,
    get: (name) => (name === 'webServer' ? webServer : undefined),
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  return { routes, scope }
}

/** A stub deck: every field the routes read, and controllable list()/get(). */
function makeDeck(overrides = {}) {
  return {
    dataDir: '/nowhere/altria-prompt-deck',
    skillsDir: '/nowhere/altria-prompt-deck/skills',
    list: async () => [],
    get: async () => undefined,
    ...overrides,
  }
}

function makeRes() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    ended: false,
    writeHead(status, headers) {
      res.status = status
      res.headers = { ...res.headers, ...headers }
      return res
    },
    end(body) {
      res.body = body === undefined ? '' : String(body)
      res.ended = true
      return res
    },
  }
  return res
}

function makeReq(method = 'GET', url = LIST_PATH) {
  return { method, url, headers: {} }
}

/** Register against the stub host and return the handler mounted at `path`. */
function mount(deck, path = LIST_PATH) {
  const host = makeHost()
  applyWebRoutes(host.scope, deck)
  const entry = host.routes.get(path)
  assert.ok(entry, '应当注册 ' + path)
  return entry
}

async function call(deck, method = 'GET', url = LIST_PATH, path = LIST_PATH) {
  const entry = mount(deck, path)
  const res = makeRes()
  await entry.handler(makeReq(method, url), res)
  return res
}

test('列表路由注册在约定路径上，kind 是 exact', () => {
  const entry = mount(makeDeck())
  assert.equal(entry.path, LIST_PATH)
  assert.equal(entry.kind, 'exact')
  assert.equal(typeof entry.handler, 'function')
})

test('路由前缀统一：列表与校验都在 /api/altria-prompt-deck/ 下', () => {
  const host = makeHost()
  applyWebRoutes(host.scope, makeDeck())
  assert.deepEqual(
    [...host.routes.keys()].sort(),
    [CHECK_PATH, DETAIL_PATH, HIDDEN_PATH, LIST_PATH, OPEN_DIR_PATH, PANEL_PATH, RESTORE_PATH].sort(),
  )
  for (const path of [LIST_PATH, CHECK_PATH, HIDDEN_PATH, RESTORE_PATH, PANEL_PATH, DETAIL_PATH, OPEN_DIR_PATH]) {
    assert.ok(path.startsWith('/api/altria-prompt-deck/'), path)
  }
})

test('列表返回 ok:true、dataDir、skillsDir，且 items 原样来自 deck.list()', async () => {
  const root = await makeRoot()
  try {
    const skillsDir = join(root, 'skills')
    await mkdir(skillsDir, { recursive: true })
    const first = {
      name: 'krea2-portrait-prompt',
      description: 'Krea 2 人像提示词',
      source: 'bundled',
      order: 2,
      invocation: { modelInvocable: true, userInvocable: true },
    }
    const second = {
      name: 'mohe-moss',
      description: 'MOSS 提示词',
      source: 'custom',
      order: 999,
      invocation: { modelInvocable: true, userInvocable: true },
    }
    // Deliberately unsorted: the route must not re-order what deck.list() gave.
    const deck = makeDeck({ dataDir: root, skillsDir, list: async () => [second, first] })

    const res = await call(deck)
    assert.equal(res.status, 200)
    assert.equal(res.ended, true)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.ok(String(res.headers['content-type']).includes('application/json'))

    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.equal(payload.dataDir, root)
    assert.equal(payload.skillsDir, skillsDir)
    assert.equal(payload.error, undefined)
    assert.equal(payload.skills.length, 2)
    // Whole entries, unchanged: a re-mapping in the route would drop these fields.
    assert.deepEqual(payload.skills, [second, first])
    assert.deepEqual(payload.skills.map((s) => s.name), ['mohe-moss', 'krea2-portrait-prompt'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skills 目录不存在时仍是 200，skills 为空并给出可读 error', async () => {
  const root = await makeRoot()
  try {
    const deck = makeDeck({ dataDir: root, skillsDir: join(root, 'skills') })
    const res = await call(deck)

    assert.equal(res.status, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.skills, [])
    assert.equal(payload.dataDir, root)
    assert.equal(payload.error.code, 'skills-dir-missing')
    assert.equal(typeof payload.error.message, 'string')
    assert.ok(payload.error.message.length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skills 路径不是文件夹时是 200 + skills-dir-unreadable', async () => {
  const root = await makeRoot()
  try {
    const skillsDir = join(root, 'skills')
    // A file where the directory should be: readdir fails the same way a
    // permission problem would, without needing an EACCES-capable platform.
    await writeFile(skillsDir, 'not a directory', 'utf8')
    const deck = makeDeck({ dataDir: root, skillsDir })
    const res = await call(deck)

    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.skills, [])
    assert.equal(payload.error.code, 'skills-dir-unreadable')
    assert.equal(typeof payload.error.message, 'string')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deck.list() 自己抛错时仍是 200 + list-failed，不白屏', async () => {
  const root = await makeRoot()
  try {
    const skillsDir = join(root, 'skills')
    await mkdir(skillsDir, { recursive: true })
    const deck = makeDeck({
      dataDir: root,
      skillsDir,
      list: async () => {
        throw new Error('扫目录时炸了')
      },
    })
    const res = await call(deck)

    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.skills, [])
    assert.equal(payload.error.code, 'list-failed')
    assert.match(payload.error.message, /扫目录时炸了/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('非 GET 请求回 405，带 allow 且 no-store', async () => {
  const deck = makeDeck()
  const res = await call(deck, 'POST')

  assert.equal(res.status, 405)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.match(String(res.headers.allow), /GET/)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'method-not-allowed')
})

test('HEAD 也放行，与 GET 同一份结构', async () => {
  const deck = makeDeck()
  const res = await call(deck, 'HEAD')
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).ok, true)
})

test('意外异常收成 500 JSON，不让请求挂住', async () => {
  const deck = {
    get dataDir() {
      throw new Error('dataDir 读不到')
    },
    skillsDir: '/nowhere/skills',
    list: async () => [],
  }
  const res = await call(deck)

  assert.equal(res.status, 500)
  assert.equal(res.ended, true)
  assert.equal(res.headers['cache-control'], 'no-store')
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(typeof payload.error.code, 'string')
  assert.match(payload.error.message, /dataDir 读不到/)
})

/* ------------------------------------------------------- check route --- */

/** A deck that answers get() for exactly one name, the way the real one does. */
function deckWithSkill(name = 'krea2-portrait-prompt', content = '# Krea 2 人像提示词\n\n正文…') {
  const calls = []
  return {
    calls,
    dataDir: '/nowhere/altria-prompt-deck',
    skillsDir: '/nowhere/altria-prompt-deck/skills',
    list: async () => [],
    get: async (candidate) => {
      calls.push(candidate)
      if (candidate !== name) return undefined
      return { name, description: 'Krea 2 人像提示词', source: 'bundled', origin: 'bundled', content }
    },
  }
}

const checkUrl = (name) => CHECK_PATH + '?name=' + encodeURIComponent(name)

test('校验路由注册在约定路径上，kind 是 exact', () => {
  const entry = mount(deckWithSkill(), CHECK_PATH)
  assert.equal(entry.path, CHECK_PATH)
  assert.equal(entry.kind, 'exact')
  assert.equal(typeof entry.handler, 'function')
})

test('技能存在：ok:true，invocation 是斜杠指令，名字与注册名一致且尾部换行', async () => {
  const deck = deckWithSkill()
  const res = await call(deck, 'GET', checkUrl('krea2-portrait-prompt'), CHECK_PATH)

  assert.equal(res.status, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.ok(String(res.headers['content-type']).includes('application/json'))

  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.name, 'krea2-portrait-prompt')
  // 指令形式是斜杠命令「/注册名」加一个换行，不是拿正文拼自然语言。
  assert.equal(payload.invocation, '/krea2-portrait-prompt' + '\n')
  assert.equal(payload.description, 'Krea 2 人像提示词')
  assert.equal(payload.source, 'bundled')
  assert.equal(payload.origin, 'bundled')
  assert.equal(payload.chars, '# Krea 2 人像提示词\n\n正文…'.length)
  // 只读：只问了一次 deck.get，没有别的动作。
  assert.deepEqual(deck.calls, ['krea2-portrait-prompt'])
})

test('技能正文读不到：200 + skill-not-found，消息里点名是哪个技能', async () => {
  const deck = deckWithSkill()
  const res = await call(deck, 'GET', checkUrl('mohe-moss'), CHECK_PATH)

  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'skill-not-found')
  assert.match(payload.error.message, /mohe-moss/)
  // 没有指令可插：客户端不该拿半截数据去插输入框。
  assert.equal(payload.invocation, undefined)
})

test('名字不合规或缺失：400 invalid-name，一次都不去碰 deck', async () => {
  const deck = deckWithSkill()

  const missing = await call(deck, 'GET', CHECK_PATH, CHECK_PATH)
  assert.equal(missing.status, 400)
  assert.equal(JSON.parse(missing.body).error.code, 'invalid-name')

  for (const bad of ['', '  ', 'a b', '../etc/passwd', 'a/b', 'krea2.portrait']) {
    const res = await call(deck, 'GET', CHECK_PATH + '?name=' + encodeURIComponent(bad), CHECK_PATH)
    assert.equal(res.status, 400, 'name=' + JSON.stringify(bad))
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'invalid-name')
    assert.equal(typeof payload.error.message, 'string')
    assert.ok(payload.error.message.length > 0)
  }

  assert.deepEqual(deck.calls, [])
})

test('名字先按 URL 解码再查，%2D 与原文等价', async () => {
  const deck = deckWithSkill()
  const res = await call(deck, 'GET', CHECK_PATH + '?name=krea2%2Dportrait%2Dprompt', CHECK_PATH)

  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.invocation, '/krea2-portrait-prompt' + '\n')
  assert.deepEqual(deck.calls, ['krea2-portrait-prompt'])
})

test('校验路由只放 GET/HEAD，POST 回 405', async () => {
  const deck = deckWithSkill()
  const post = await call(deck, 'POST', checkUrl('krea2-portrait-prompt'), CHECK_PATH)
  assert.equal(post.status, 405)
  assert.equal(JSON.parse(post.body).error.code, 'method-not-allowed')

  const head = await call(deck, 'HEAD', checkUrl('krea2-portrait-prompt'), CHECK_PATH)
  assert.equal(head.status, 200)
  assert.deepEqual(deck.calls, ['krea2-portrait-prompt'])
})

test('deck.get 抛错时收成 500 JSON，不让请求挂住', async () => {
  const deck = {
    dataDir: '/nowhere/altria-prompt-deck',
    skillsDir: '/nowhere/altria-prompt-deck/skills',
    list: async () => [],
    get: async () => {
      throw new Error('读正文时炸了')
    },
  }
  const res = await call(deck, 'GET', checkUrl('mohe-moss'), CHECK_PATH)

  assert.equal(res.status, 500)
  assert.equal(res.ended, true)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.match(payload.error.message, /读正文时炸了/)
})


/* -------------------------------------------------------- hidden route --- */

/** A request body that arrives the way a real one does: as chunks. */
function makeBodyReq(payload, method = 'POST') {
  const chunks = typeof payload === 'string'
    ? [Buffer.from(payload, 'utf8')]
    : [Buffer.from(JSON.stringify(payload), 'utf8')]
  return {
    method,
    url: HIDDEN_PATH,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** Drive the already-registered handler with a prepared request. */
async function callWith(deck, req, path = HIDDEN_PATH) {
  const entry = mount(deck, path)
  const res = makeRes()
  await entry.handler(req, res)
  return res
}

/** Write <root>/skills/<name>/SKILL.md and hand back what landed there. */
async function putSkill(root, name, description = '测试技能') {
  const dir = join(root, 'skills', name)
  await mkdir(dir, { recursive: true })
  const body = '---\nname: ' + name + '\ndescription: ' + description + '\n---\n# 正文\n\n这一行是正文。\n'
  await writeFile(join(dir, 'SKILL.md'), body, 'utf8')
  return { dir, body }
}

/** The real deck over a throwaway data root — the route's actual dependency. */
function realDeck(root) {
  return createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: { warn() {} } })
}

test('关闭路由注册在约定路径上，kind 是 exact', () => {
  const entry = mount(makeDeck(), HIDDEN_PATH)
  assert.equal(entry.path, HIDDEN_PATH)
  assert.equal(entry.kind, 'exact')
  assert.equal(typeof entry.handler, 'function')
  assert.equal(HIDDEN_PATH, '/api/altria-prompt-deck/hidden')
})

test('关闭路由只放 POST：GET/HEAD/PUT/DELETE 回 405，allow 只有 POST', async () => {
  const deck = makeDeck()
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    const res = await callWith(deck, makeReq(method, HIDDEN_PATH))
    assert.equal(res.status, 405, method)
    assert.equal(res.headers.allow, 'POST')
    assert.equal(res.headers['cache-control'], 'no-store')
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'method-not-allowed')
  }
})

test('关掉一个存在的技能：200 ok:true，名单带上它，返回的列表里已经没有它', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    await putSkill(root, 'qwen-image-prompt', 'Qwen 提示词')
    const deck = realDeck(root)

    const res = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: true }))
    assert.equal(res.status, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.ok(String(res.headers['content-type']).includes('application/json'))

    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.hidden, ['mohe-moss'])
    assert.deepEqual(payload.skills.map((skill) => skill.name), ['qwen-image-prompt'])
    assert.deepEqual(await deck.hidden(), ['mohe-moss'])
    // 被关掉的技能不能取正文：点名字插入的路径也就断了。
    assert.equal(await deck.get('mohe-moss'), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('重新打开：名单里没有它了，技能回到返回的列表', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)
    await deck.setHidden('mohe-moss', true)

    const res = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: false }))
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.hidden, [])
    assert.deepEqual(payload.skills.map((skill) => skill.name), ['mohe-moss'])
    assert.deepEqual(await deck.hidden(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('重复关同一个技能是幂等的：名单里只有一条，仍是 200', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)
    await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: true }))
    const again = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: true }))

    assert.equal(again.status, 200)
    assert.deepEqual(JSON.parse(again.body).hidden, ['mohe-moss'])
    assert.deepEqual(await deck.hidden(), ['mohe-moss'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('名字缺失或不合规：400 invalid-name，一次都不碰 state.json', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)

    for (const name of ['', '   ', 'a b', '../etc/passwd', 'a/b', 'mohe.moss', '带 空格']) {
      const res = await callWith(deck, makeBodyReq({ name, hidden: true }))
      assert.equal(res.status, 400, 'name=' + JSON.stringify(name))
      const payload = JSON.parse(res.body)
      assert.equal(payload.ok, false)
      assert.equal(payload.error.code, 'invalid-name')
      assert.equal(typeof payload.error.message, 'string')
      assert.ok(payload.error.message.length > 0)
    }

    const missing = await callWith(deck, makeBodyReq({ hidden: true }))
    assert.equal(missing.status, 400)
    assert.equal(JSON.parse(missing.body).error.code, 'invalid-name')

    await assert.rejects(readFile(deck.statePath, 'utf8'), '不合规的请求不该写 state.json')
    assert.deepEqual((await deck.list()).map((skill) => skill.name), ['mohe-moss'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('hidden 不是布尔值：400 invalid-hidden，不写 state.json', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)

    for (const hidden of ['true', 1, 0, null, {}]) {
      const res = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden }))
      assert.equal(res.status, 400, 'hidden=' + JSON.stringify(hidden))
      assert.equal(JSON.parse(res.body).error.code, 'invalid-hidden')
    }

    // 字段整个缺了也是同一个答案：猜一个默认值就是在替用户做决定。
    const missing = await callWith(deck, makeBodyReq({ name: 'mohe-moss' }))
    assert.equal(missing.status, 400)
    assert.equal(JSON.parse(missing.body).error.code, 'invalid-hidden')

    await assert.rejects(readFile(deck.statePath, 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('技能不存在：404 skill-not-found，不伪造成功、不写名单', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)

    const res = await callWith(deck, makeBodyReq({ name: 'no-such-skill', hidden: true }))
    assert.equal(res.status, 404)
    assert.equal(res.headers['cache-control'], 'no-store')
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'skill-not-found')
    assert.match(payload.error.message, /no-such-skill/)
    assert.equal(payload.hidden, undefined)

    await assert.rejects(readFile(deck.statePath, 'utf8'))
    assert.deepEqual(await deck.hidden(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('请求体不是 JSON 对象：400 invalid-body，不写 state.json', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)

    for (const raw of ['', 'not json', '[]', '"just a string"', 'null', '42']) {
      const res = await callWith(deck, makeBodyReq(raw))
      assert.equal(res.status, 400, 'body=' + JSON.stringify(raw))
      const payload = JSON.parse(res.body)
      assert.equal(payload.ok, false)
      assert.equal(payload.error.code, 'invalid-body')
    }

    await assert.rejects(readFile(deck.statePath, 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('请求体超过上限：400 body-too-large，不写 state.json', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)
    const huge = JSON.stringify({ name: 'x'.repeat(70 * 1024), hidden: true })

    const res = await callWith(deck, makeBodyReq(huge))
    assert.equal(res.status, 400)
    assert.equal(JSON.parse(res.body).error.code, 'body-too-large')
    await assert.rejects(readFile(deck.statePath, 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deck.setHidden 抛错时收成 500 JSON，不假装关掉了', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = {
      dataDir: root,
      skillsDir: join(root, 'skills'),
      list: async () => [],
      hidden: async () => [],
      setHidden: async () => {
        throw new Error('state.json 写不进去')
      },
    }

    const res = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: true }))
    assert.equal(res.status, 500)
    assert.equal(res.ended, true)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.match(payload.error.message, /state\.json 写不进去/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('关掉只动隐藏名单：技能文件逐字节不变，换一个 deck 实例（等同重启）仍关着', async () => {
  const root = await makeRoot()
  try {
    const { dir } = await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const mdPath = join(dir, 'SKILL.md')
    const before = await readFile(mdPath)
    const deck = realDeck(root)

    const res = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: true }))
    assert.equal(res.status, 200)

    const after = await readFile(mdPath)
    assert.ok(after.equals(before), '技能正文必须逐字节不变')
    assert.ok((await readdir(dir)).includes('SKILL.md'), '技能文件夹原地还在')

    // 新实例读同一份数据目录：等同关掉 DSH 再打开。
    const restarted = realDeck(root)
    assert.deepEqual(await restarted.hidden(), ['mohe-moss'])
    const listRes = await call(restarted, 'GET', LIST_PATH, LIST_PATH)
    const payload = JSON.parse(listRes.body)
    assert.deepEqual(payload.skills, [])
    assert.deepEqual(payload.hidden, ['mohe-moss'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列表 payload 带上隐藏名单（其余字段照旧），面板才能画出已隐藏区', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)
    await deck.setHidden('mohe-moss', true)

    const res = await call(deck, 'GET', LIST_PATH, LIST_PATH)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.hidden, ['mohe-moss'])
    assert.deepEqual(payload.skills, [])
    assert.equal(payload.dataDir, root)
    assert.equal(payload.skillsDir, join(root, 'skills'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


/* ------------------------------------------------------- restore route --- */

/** A POST to the restore route, with the small JSON body the pane really sends. */
function restoreReq(method = 'POST') {
  return makeReq(method, RESTORE_PATH)
}

/** Drive the restore handler on a deck, with an already-registered stub host. */
async function callRestore(deck, method = 'POST') {
  return callWith(deck, restoreReq(method), RESTORE_PATH)
}

test('恢复路由注册在约定路径上，kind 是 exact', () => {
  const entry = mount(makeDeck({ seed: async () => ({ ok: true, seeded: [], skipped: [], failed: [] }) }), RESTORE_PATH)
  assert.equal(entry.path, RESTORE_PATH)
  assert.equal(entry.kind, 'exact')
  assert.equal(typeof entry.handler, 'function')
  assert.equal(RESTORE_PATH, '/api/altria-prompt-deck/restore')
})

test('恢复路由只放 POST：GET/HEAD/PUT/DELETE 回 405，allow 只有 POST', async () => {
  let seedCalls = 0
  const deck = makeDeck({
    seed: async () => {
      seedCalls += 1
      return { ok: true, seeded: [], skipped: [], failed: [] }
    },
  })
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    const res = await callRestore(deck, method)
    assert.equal(res.status, 405, method)
    assert.equal(res.headers.allow, 'POST')
    assert.equal(res.headers['cache-control'], 'no-store')
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'method-not-allowed')
  }
  // 一次都没跑到播种：405 是拒绝，不是失败的恢复。
  assert.equal(seedCalls, 0)
})

test('恢复把 seed() 的结果原样带回，再附上刷新后的列表', async () => {
  const seedResult = { ok: true, seeded: ['krea2-portrait-prompt'], skipped: ['mohe-moss'], failed: [] }
  const refreshed = [
    { name: 'krea2-portrait-prompt', source: 'bundled' },
    { name: 'mohe-moss', source: 'bundled' },
  ]
  let seedCalls = 0
  const deck = makeDeck({
    seed: async () => {
      seedCalls += 1
      return seedResult
    },
    list: async () => refreshed,
  })

  const res = await callRestore(deck)
  assert.equal(res.status, 200)
  assert.equal(res.ended, true)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.ok(String(res.headers['content-type']).includes('application/json'))

  // 只有约定的四类字段加一张刷新后的列表，没有第二套命名的影子字段。
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    seeded: ['krea2-portrait-prompt'],
    skipped: ['mohe-moss'],
    failed: [],
    skills: refreshed,
  })
  assert.equal(seedCalls, 1)
})

test('恢复失败时 ok:false 与 failed 逐条带回名字和原因，不抹平成成功', async () => {
  const seedResult = {
    ok: false,
    seeded: [],
    skipped: [],
    failed: [
      { name: 'broken-skill', reason: '模板不合规，见上一行 warn' },
      { name: 'locked-skill', reason: 'EACCES: permission denied' },
    ],
  }
  const deck = makeDeck({ seed: async () => seedResult, list: async () => [] })

  const res = await callRestore(deck)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.deepEqual(payload.failed, seedResult.failed)
  assert.deepEqual(payload.failed.map((item) => item.name), ['broken-skill', 'locked-skill'])
})

test('刷新列表自己失败时，恢复的真实结果照样带回，不谎报列表', async () => {
  const seedResult = { ok: true, seeded: ['krea2-portrait-prompt'], skipped: [], failed: [] }
  const deck = makeDeck({
    seed: async () => seedResult,
    list: async () => {
      throw new Error('扫目录时炸了')
    },
  })

  const res = await callRestore(deck)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.seeded, ['krea2-portrait-prompt'])
  assert.deepEqual(payload.skipped, [])
  assert.deepEqual(payload.failed, [])
  // 没有列表可给时宁可空着，也不编一张假的列表。
  assert.equal(payload.skills, undefined)
})

test('deck 没有 seed 能力时回 500 seed-unavailable，不假装恢复成功', async () => {
  const deck = makeDeck()
  const res = await callRestore(deck)

  assert.equal(res.status, 500)
  assert.equal(res.ended, true)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'seed-unavailable')
  assert.equal(payload.seeded, undefined)
})

test('deck.seed 抛错时收成 500 JSON，请求不挂住', async () => {
  const deck = makeDeck({
    seed: async () => {
      throw new Error('复制时炸了')
    },
  })
  const res = await callRestore(deck)

  assert.equal(res.status, 500)
  assert.equal(res.ended, true)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.match(payload.error.message, /复制时炸了/)
})


/* --------------------------------------- restore against the real deck --- */

/** A SKILL.md that the scanner accepts: frontmatter name/description, then a body. */
function skillDoc(name, description, body = '这一行是正文。') {
  return '---\nname: ' + name + '\ndescription: ' + description + '\n---\n# 正文\n\n' + body + '\n'
}

/** Write one factory template under <root>/templates/<name>. */
async function putTemplate(root, name, description, body) {
  const dir = join(root, 'templates', name)
  await mkdir(dir, { recursive: true })
  const text = skillDoc(name, description, body)
  await writeFile(join(dir, 'SKILL.md'), text, 'utf8')
  return text
}

/** A real deck over a throwaway root, with templates at <root>/templates. */
function templateDeck(root) {
  return createDeck({ dataDir: root, templateDir: join(root, 'templates'), logger: { warn() {} } })
}

test('重新扫描就是重新 GET /list：新建与删掉的技能立刻反映，不留缓存', async () => {
  const root = await makeRoot()
  try {
    await putTemplate(root, 'alpha', '出厂技能 A')
    const deck = templateDeck(root)
    await deck.seed()

    const first = JSON.parse((await call(deck, 'GET', LIST_PATH, LIST_PATH)).body)
    assert.deepEqual(first.skills.map((skill) => skill.name), ['alpha'])

    // 文件系统变了：一个删掉，一个手工放进去。
    await rm(join(root, 'skills', 'alpha'), { recursive: true, force: true })
    await putSkill(root, 'my-own', '自己写的')

    const second = JSON.parse((await call(deck, 'GET', LIST_PATH, LIST_PATH)).body)
    assert.deepEqual(second.skills.map((skill) => skill.name), ['my-own'])
    assert.equal(second.skills[0].source, 'custom')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('删掉一个出厂技能后恢复出厂：它被补回来，正文与模板逐字节一致', async () => {
  const root = await makeRoot()
  try {
    const templateText = await putTemplate(root, 'alpha', '出厂技能 A', '# 出厂正文')
    await putTemplate(root, 'beta', '出厂技能 B')
    const deck = templateDeck(root)
    // 插件已经启动过：本次进程的播种跑完了，这正是用户点「恢复出厂」时所处的状态。
    // 用 ready() 而不是裸 seed()，是因为 /list 会等这个 promise —— 播种跑完之前
    // 删掉的文件会被下一个列表请求顺手补回来，那就测不到恢复出厂本身了。
    await deck.ready()

    const target = join(root, 'skills', 'alpha')
    await rm(target, { recursive: true, force: true })
    const before = JSON.parse((await call(deck, 'GET', LIST_PATH, LIST_PATH)).body)
    assert.deepEqual(before.skills.map((skill) => skill.name), ['beta'])

    const res = await callRestore(deck)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.seeded, ['alpha'])
    assert.deepEqual(payload.skipped, ['beta'])
    assert.deepEqual(payload.failed, [])

    // 文件真的回来了，内容就是模板那一份。
    const restored = await readFile(join(target, 'SKILL.md'), 'utf8')
    assert.equal(restored, templateText)
    // 列表也是恢复后的那一份，不用再手动刷新。
    assert.deepEqual(payload.skills.map((skill) => skill.name).sort(), ['alpha', 'beta'])
    assert.equal(payload.skills.find((skill) => skill.name === 'alpha').source, 'bundled')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('恢复出厂不动自建技能，也不覆盖改过的出厂技能', async () => {
  const root = await makeRoot()
  try {
    await putTemplate(root, 'alpha', '出厂技能 A', '# 出厂正文')
    await putTemplate(root, 'gamma', '出厂技能 C', '# 出厂正文 C')
    const deck = templateDeck(root)
    // 插件已经启动过：本次进程的播种跑完了。
    await deck.ready()

    // 用户改过的出厂技能：只动正文，名字不变。
    const alphaPath = join(root, 'skills', 'alpha', 'SKILL.md')
    const edited = skillDoc('alpha', '出厂技能 A', '# 我改过的正文')
    await writeFile(alphaPath, edited, 'utf8')
    // 用户自建技能。
    const { dir: customDir } = await putSkill(root, 'my-own', '自己写的')
    const customBytes = await readFile(join(customDir, 'SKILL.md'))

    const res = await callRestore(deck)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.seeded, [])
    assert.deepEqual(payload.skipped, ['alpha', 'gamma'])
    assert.deepEqual(payload.failed, [])

    // 改过的正文一字不变，自建技能逐字节不变。
    assert.equal(await readFile(alphaPath, 'utf8'), edited)
    assert.ok((await readFile(join(customDir, 'SKILL.md'))).equals(customBytes))

    // 三态：没动过的 gamma 是出厂，改过正文的 alpha 是「出厂·已改」但 source
    // 仍按二值说 bundled，自己放的 my-own 才是自定义。
    const sources = Object.fromEntries(payload.skills.map((skill) => [skill.name, skill.source]))
    assert.deepEqual(sources, { alpha: 'bundled', gamma: 'bundled', 'my-own': 'custom' })
    const origins = Object.fromEntries(payload.skills.map((skill) => [skill.name, skill.origin]))
    assert.deepEqual(origins, { alpha: 'edited', gamma: 'bundled', 'my-own': 'custom' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('恢复出厂后关掉的技能仍然关着：恢复只补文件，不动隐藏名单', async () => {
  const root = await makeRoot()
  try {
    await putTemplate(root, 'alpha', '出厂技能 A')
    await putTemplate(root, 'beta', '出厂技能 B')
    const deck = templateDeck(root)
    await deck.seed()
    await deck.setHidden('beta', true)

    const res = await callRestore(deck)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.deepEqual(payload.skills.map((skill) => skill.name), ['alpha'])
    assert.deepEqual(await deck.hidden(), ['beta'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


/* ------------------------------------------- 播种与列表的顺序（/list 等它） --- */

test('列表接口返回前先等播种落定：list 一定在 ready 之后才跑', async () => {
  const root = await makeRoot()
  try {
    const skillsDir = join(root, 'skills')
    await mkdir(skillsDir, { recursive: true })
    const order = []
    const deck = makeDeck({
      dataDir: root,
      skillsDir,
      ready: async () => {
        order.push('ready')
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('ready-done')
        return { ok: true, seeded: [], skipped: [], failed: [] }
      },
      list: async () => {
        order.push('list')
        return []
      },
    })

    const res = await call(deck)
    assert.equal(res.status, 200)
    assert.deepEqual(order, ['ready', 'ready-done', 'list'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('播种那一步抛错也照样回 200 与技能：列表不被播种拖死', async () => {
  const root = await makeRoot()
  try {
    const skillsDir = join(root, 'skills')
    await mkdir(skillsDir, { recursive: true })
    const deck = makeDeck({
      dataDir: root,
      skillsDir,
      ready: async () => {
        throw new Error('播种炸了')
      },
      list: async () => [{ name: 'alpha', description: 'A', source: 'bundled' }],
    })

    const res = await call(deck)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.skills.map((skill) => skill.name), ['alpha'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('恢复出厂也先等播种落定，再跑自己那一次', async () => {
  const order = []
  const deck = makeDeck({
    ready: async () => {
      order.push('ready')
    },
    seed: async () => {
      order.push('seed')
      return { ok: true, seeded: [], skipped: [], failed: [] }
    },
    list: async () => [],
  })

  const res = await callRestore(deck)
  assert.equal(res.status, 200)
  assert.deepEqual(order, ['ready', 'seed'])
})

/* -------------------------------------- 目录存在性交给 deck，不在路由里拼路径 --- */

test('关闭路由的存在性判断走 deck.has：说没有就 404，一次都不写 state', async () => {
  const asked = []
  const deck = makeDeck({
    has: async (name) => {
      asked.push(name)
      return false
    },
    setHidden: async () => {
      throw new Error('不该走到写')
    },
  })

  const res = await callWith(deck, makeBodyReq({ name: 'ghost-skill', hidden: true }))
  assert.equal(res.status, 404)
  assert.equal(JSON.parse(res.body).error.code, 'skill-not-found')
  assert.deepEqual(asked, ['ghost-skill'], '存在性必须是 deck.has 答的，不许路由自己拼 skillsDir/name/SKILL.md')
})

test('关掉之后写接口把两段都回传：已启用的少一个、已关闭的多一个，面板不用再拉一次', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    await putSkill(root, 'qwen-image-prompt', 'Qwen 提示词')
    const deck = realDeck(root)

    const res = await callWith(deck, makeBodyReq({ name: 'mohe-moss', hidden: true }))
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.deepEqual(payload.hidden, ['mohe-moss'])
    assert.deepEqual(payload.skills.map((skill) => skill.name), ['qwen-image-prompt'])
    assert.deepEqual(
      payload.hiddenSkills.map((skill) => skill.name),
      ['mohe-moss'],
      'POST 也要把已关闭那一段的完整条目带回来，否则面板得刷新一次才画得出来',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列表把跳过的目录连原因一起带回来，面板才能说清楚为什么没反应', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    await mkdir(join(root, 'skills', 'no-entry'), { recursive: true })
    const deck = realDeck(root)

    const res = await call(deck)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.deepEqual(payload.skills.map((skill) => skill.name), ['mohe-moss'])
    assert.equal(payload.skipped.length, 1)
    assert.equal(payload.skipped[0].dir, 'no-entry')
    assert.ok(String(payload.skipped[0].reason).length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('分组保存往返：POST /panel 写进去，GET /list 带回来，技能文件一个字节不动', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)
    const before = await readFile(join(root, 'skills', 'mohe-moss', 'SKILL.md'))

    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const res = makeRes()
    await host.routes.get(PANEL_PATH).handler(
      makeBodyReq({
        groups: [{ id: 'g1', name: '反推' }],
        skills: { 'mohe-moss': { group: 'g1', note: '主力' } },
      }),
      res,
    )

    assert.equal(res.status, 200)
    const saved = JSON.parse(res.body)
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.panel.groups, [{ id: 'g1', name: '反推' }])
    assert.deepEqual(saved.panel.skills, { 'mohe-moss': { group: 'g1', note: '主力' } })

    const list = makeRes()
    await host.routes.get(LIST_PATH).handler(makeReq(), list)
    const payload = JSON.parse(list.body)
    assert.deepEqual(payload.panel.groups, [{ id: 'g1', name: '反推' }])
    assert.equal(payload.panel.skills['mohe-moss'].note, '主力')

    // 只影响面板显示：技能正文逐字节未变。
    assert.deepEqual(await readFile(join(root, 'skills', 'mohe-moss', 'SKILL.md')), before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('分组接口的坏请求一律 400，且不写状态', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'mohe-moss', 'MOSS 提示词')
    const deck = realDeck(root)
    const host = makeHost()
    applyWebRoutes(host.scope, deck)

    for (const body of ['not json', '[]', JSON.stringify({ groups: 'x' }), JSON.stringify({ skills: 1 })]) {
      const res = makeRes()
      await host.routes.get(PANEL_PATH).handler(makeBodyReq(body), res)
      assert.equal(res.status, 400, body)
    }
    assert.deepEqual(await deck.panel(), { groups: [], skills: {} })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
