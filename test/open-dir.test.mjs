import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OPEN_DIR_PATH, applyWebRoutes } from '../routes.js'
import { createDeck } from '../deck.js'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function makeHost() {
  const routes = new Map()
  return {
    scope: { webServer: { register(entry) { routes.set(entry.path, entry); return () => routes.delete(entry.path) } } },
    routes,
  }
}

function makeReq(method, url, body) {
  // 与 routes.test.mjs 的桩一致：readBody 从 req.body 的 preset 拿正文。
  return { method, url, headers: {}, body: body || undefined }
}

function makeRes() {
  return {
    statusCode: 0, headers: {}, body: '',
    writeHead(code, hs) { this.statusCode = code; Object.assign(this.headers, hs || {}) },
    end(text) { this.body = text || '' },
  }
}

test('open-dir 只放行数据目录内的路径，越界 403', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deck-open-'))
  try {
    await mkdir(join(root, 'skills', 'alpha'), { recursive: true })
    const deck = await createDeck({ dataDir: root })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(OPEN_DIR_PATH)
    assert.ok(entry, 'open-dir 路由要注册在约定路径上')
    const res = makeRes()
    await entry.handler(makeReq('POST', OPEN_DIR_PATH, JSON.stringify({ path: 'C:\\Windows' })), res)
    assert.equal(res.statusCode, 403, '数据目录外的路径必须被拒')
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'path-outside')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('open-dir 对不存在的目录回 404', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deck-open-'))
  try {
    const deck = await createDeck({ dataDir: root })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(OPEN_DIR_PATH)
    const res = makeRes()
    await entry.handler(makeReq('POST', OPEN_DIR_PATH, JSON.stringify({ path: join(root, 'no-such-dir') })), res)
    assert.equal(res.statusCode, 404)
    assert.equal(JSON.parse(res.body).error.code, 'not-found')
  } finally { await rm(root, { recursive: true, force: true }) }
})