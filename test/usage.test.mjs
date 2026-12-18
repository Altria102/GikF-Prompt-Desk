import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeck } from '../deck.js'
import { USAGE_PATH, applyWebRoutes } from '../routes.js'

function makeLogger() { return { warn() {}, info() {}, log() {} } }

async function makeRoot() {
  return mkdtemp(join(tmpdir(), 'deck-usage-'))
}

/** 一个最小可用技能目录。 */
async function putSkill(root, name, description) {
  const dir = join(root, 'skills', name)
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
  const text = '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n正文\n'
  await writeFile(join(dir, 'SKILL.md'), text, 'utf8')
  return dir
}

test('recordUsage 首次记录：count=1，lastUsed 是 ISO 时间', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    await deck.recordUsage('alpha')
    const usage = await deck.usageOf('alpha')
    assert.equal(usage.count, 1)
    assert.ok(!Number.isNaN(Date.parse(usage.lastUsed)), 'lastUsed 应是可解析的时间')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('recordUsage 累加：两次调用 count=2', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    await deck.recordUsage('alpha')
    await deck.recordUsage('alpha')
    const usage = await deck.usageOf('alpha')
    assert.equal(usage.count, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('recordUsage 未知名抛错：不存在的技能不产生用量记录', async () => {
  const root = await makeRoot()
  try {
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    await assert.rejects(() => deck.recordUsage('no-such'), /没有这个技能|不存在|unknown/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('overview 载荷带 usage 映射：没记录的技能不在映射里', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    await putSkill(root, 'beta', '技能 B')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    await deck.recordUsage('alpha')
    const { usage } = await deck.overview()
    assert.equal(usage.alpha.count, 1)
    assert.equal(usage.beta, undefined, '没用过的技能不出现在 usage 里')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('旧 state.json（含 seeded/seedVersion/seedFingerprint）读取不报错，键被忽略', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const legacy = {
      seeded: ['krea2-portrait-prompt'],
      seedVersion: 1,
      seedFingerprint: 'abc',
      hidden: ['beta'],
      panel: { groups: [], skills: {} },
    }
    await writeFile(join(root, 'state.json'), JSON.stringify(legacy), 'utf8')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const { entries, hidden } = await deck.overview()
    assert.deepEqual(hidden, ['beta'], 'hidden 语义保留')
    assert.ok(entries.every((entry) => entry.name !== 'beta'))
    // recordUsage 之后的 state.json 不应再带 seed 键
    await deck.recordUsage('alpha')
    const raw = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
    assert.equal(raw.seeded, undefined)
    assert.equal(raw.seedFingerprint, undefined)
    assert.ok(raw.usage && raw.usage.alpha, 'usage 写进去了')
    assert.deepEqual(raw.hidden, ['beta'], 'hidden 原样保留')
  } finally { await rm(root, { recursive: true, force: true }) }
})

/* ------------------------------ usage 路由 ------------------------------ */

function makeHost() {
  const routes = new Map()
  return {
    scope: { webServer: { register(entry) { routes.set(entry.path, entry); return () => routes.delete(entry.path) } } },
    routes,
  }
}

function makeReq(method, url, body) {
  return { method, url, headers: {}, body: body || undefined }
}

function makeRes() {
  return {
    statusCode: 0, headers: {}, body: '',
    writeHead(code, hs) { this.statusCode = code; Object.assign(this.headers, hs || {}) },
    end(text) { this.body = text || '' },
  }
}

test('POST /usage 累加成功回 200；GET 回 405；未知名 404', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(USAGE_PATH)
    assert.ok(entry, 'usage 路由要注册在约定路径上')

    const res = makeRes()
    await entry.handler(makeReq('POST', USAGE_PATH, JSON.stringify({ name: 'alpha' })), res)
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).ok, true)

    const res2 = makeRes()
    await entry.handler(makeReq('GET', USAGE_PATH), res2)
    assert.equal(res2.statusCode, 405)

    const res3 = makeRes()
    await entry.handler(makeReq('POST', USAGE_PATH, JSON.stringify({ name: 'no-such' })), res3)
    assert.equal(res3.statusCode, 404)
  } finally { await rm(root, { recursive: true, force: true }) }
})
