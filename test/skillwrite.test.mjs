import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeck } from '../deck.js'
import { SAVE_SKILL_PATH, COPY_SKILL_PATH, applyWebRoutes } from '../routes.js'

function makeLogger() { return { warn() {}, info() {}, log() {} } }

async function makeRoot() { return mkdtemp(join(tmpdir(), 'deck-skillwrite-')) }

async function putSkill(root, name, description) {
  const dir = join(root, 'skills', name)
  await mkdir(dir, { recursive: true })
  const text = '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n原正文\n'
  await writeFile(join(dir, 'SKILL.md'), text, 'utf8')
  return dir
}

function makeHost() {
  const routes = new Map()
  return {
    scope: { webServer: { register(entry) { routes.set(entry.path, entry); return () => routes.delete(entry.path) } } },
    routes,
  }
}

function makeReq(method, url, body) { return { method, url, headers: {}, body: body || undefined } }

function makeRes() {
  const res = {
    statusCode: 0, headers: {}, body: '',
    writeHead(code, hs) { this.statusCode = code; Object.assign(this.headers, hs || {}) },
    end(text) { this.body = text === undefined ? '' : String(text) },
  }
  return res
}

/* ------------------------------- save-skill ------------------------------- */

test('save-skill 写回成功：磁盘上 SKILL.md 变成新内容，list 立即反映', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(SAVE_SKILL_PATH)
    assert.ok(entry, 'save-skill 路由要注册在约定路径上')

    const res = makeRes()
    const content = '---\nname: alpha\ndescription: 改过的描述\n---\n\n新正文\n'
    await entry.handler(makeReq('POST', SAVE_SKILL_PATH, JSON.stringify({ name: 'alpha', content })), res)
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).ok, true)

    const onDisk = await readFile(join(root, 'skills', 'alpha', 'SKILL.md'), 'utf8')
    assert.equal(onDisk, content, '磁盘字节 = 发来的内容')
    const [listed] = await deck.list()
    assert.equal(listed.description, '改过的描述', 'list 立即反映新内容，无缓存')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('save-skill 越界名（../ 或不存在）回 400/404，不写任何文件', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(SAVE_SKILL_PATH)

    const res1 = makeRes()
    await entry.handler(makeReq('POST', SAVE_SKILL_PATH, JSON.stringify({ name: '../escape', content: 'x' })), res1)
    assert.equal(res1.statusCode, 400, '非法名 400')

    const res2 = makeRes()
    await entry.handler(makeReq('POST', SAVE_SKILL_PATH, JSON.stringify({ name: 'no-such', content: 'x' })), res2)
    assert.equal(res2.statusCode, 404, '名单外 404')

    const onDisk = await readFile(join(root, 'skills', 'alpha', 'SKILL.md'), 'utf8')
    assert.match(onDisk, /原正文/, '其他技能文件一个字节没动')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('save-skill 内容缺 frontmatter 回 400，写回会被拒', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(SAVE_SKILL_PATH)

    const res = makeRes()
    await entry.handler(makeReq('POST', SAVE_SKILL_PATH, JSON.stringify({ name: 'alpha', content: '没有 frontmatter 的正文' })), res)
    assert.equal(res.statusCode, 400, '缺 frontmatter 的内容不许写回（写了列表就坏）')
  } finally { await rm(root, { recursive: true, force: true }) }
})

/* ------------------------------- copy-skill ------------------------------- */

test('copy-skill 复制成功：新目录出现，list 多一行，源不动', async () => {
  const root = await makeRoot()
  try {
    const dir = await putSkill(root, 'alpha', '技能 A')
    // 技能带子文件，验证整目录复制
    await writeFile(join(dir, 'notes.md'), '附属说明\n', 'utf8')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(COPY_SKILL_PATH)
    assert.ok(entry, 'copy-skill 路由要注册在约定路径上')

    const res = makeRes()
    await entry.handler(makeReq('POST', COPY_SKILL_PATH, JSON.stringify({ name: 'alpha' })), res)
    assert.equal(res.statusCode, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.equal(payload.name, 'alpha-copy', '新技能名 = 原名 + -copy')

    const copied = await readFile(join(root, 'skills', 'alpha-copy', 'SKILL.md'), 'utf8')
    assert.match(copied, /技能 A/, 'SKILL.md 内容被复制')
    assert.equal(await readFile(join(root, 'skills', 'alpha-copy', 'notes.md'), 'utf8'), '附属说明\n', '子文件一起复制')
    assert.equal(await readFile(join(root, 'skills', 'alpha', 'SKILL.md'), 'utf8'), '---\nname: alpha\ndescription: 技能 A\n---\n\n原正文\n', '源目录一个字节没动')

    const names = (await deck.list()).map((skill) => skill.name)
    assert.deepEqual(names.sort(), ['alpha', 'alpha-copy'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('copy-skill 重名自动后缀：再复制得到 alpha-copy-2', async () => {
  const root = await makeRoot()
  try {
    await putSkill(root, 'alpha', '技能 A')
    await putSkill(root, 'alpha-copy', '已经有一份')
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(COPY_SKILL_PATH)

    const res = makeRes()
    await entry.handler(makeReq('POST', COPY_SKILL_PATH, JSON.stringify({ name: 'alpha' })), res)
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).name, 'alpha-copy-2')
    const entries = await readdir(join(root, 'skills'))
    assert.ok(entries.includes('alpha-copy-2'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('copy-skill 源不存在 404；名字越界 400', async () => {
  const root = await makeRoot()
  try {
    const deck = createDeck({ dataDir: root, logger: makeLogger() })
    const host = makeHost()
    applyWebRoutes(host.scope, deck)
    const entry = host.routes.get(COPY_SKILL_PATH)

    const res1 = makeRes()
    await entry.handler(makeReq('POST', COPY_SKILL_PATH, JSON.stringify({ name: 'no-such' })), res1)
    assert.equal(res1.statusCode, 404)

    const res2 = makeRes()
    await entry.handler(makeReq('POST', COPY_SKILL_PATH, JSON.stringify({ name: '../escape' })), res2)
    assert.equal(res2.statusCode, 400)
  } finally { await rm(root, { recursive: true, force: true }) }
})
