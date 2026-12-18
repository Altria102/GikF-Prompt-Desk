/**
 * HTTP layer of the Altria prompt deck.
 *
 * Split out of index.js so it can be imported by `node --test` without the DSH
 * runtime: this module depends on nothing but node builtins and the deck.
 *
 * Four routes — two read, two write:
 *   GET  /api/altria-prompt-deck/list                   everything the pane draws
 *   GET  /api/altria-prompt-deck/check?name=<skill>     is this skill's body readable,
 *                                                       and what exactly does a click insert
 *   POST /api/altria-prompt-deck/hidden                 switch one skill off or on:
 *                                                       { name, hidden } → { ok, hidden, skills }
 *   POST /api/altria-prompt-deck/restore                refill missing factory templates only:
 *                                                       → { ok, seeded, skipped, failed, skills }
 *
 * The hidden route only ever touches the hidden list in state.json. A skill that
 * is switched off keeps its folder and its bytes; it merely stops being listed
 * and stops resolving, which is what makes "关掉 ≠ 删除" true rather than a slogan.
 *
 * The restore route adds files and never overwrites one: it is deck.seed() and
 * nothing else, so a deleted factory skill comes back while an edited one and a
 * hand-made one are left exactly as they are.
 *
 * The check route exists so a click can fail *before* it touches the composer:
 * a skill whose SKILL.md is gone (deleted, hidden, renamed) gets a readable
 * notice instead of a slash command that would load nothing.
 */
import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'
import { isValidSkillName, messageOf } from './deck.js'

/** The plugin's whole HTTP prefix lives here. */
export const LIST_PATH = '/api/altria-prompt-deck/list'
export const CHECK_PATH = '/api/altria-prompt-deck/check'
export const HIDDEN_PATH = '/api/altria-prompt-deck/hidden'
export const RESTORE_PATH = '/api/altria-prompt-deck/restore'
export const PANEL_PATH = '/api/altria-prompt-deck/panel'
export const DETAIL_PATH = '/api/altria-prompt-deck/detail'
export const OPEN_DIR_PATH = '/api/altria-prompt-deck/open-dir'

/**
 * Cap on a request body. The biggest legitimate body here is a skill name plus a
 * boolean, so anything past this is a client bug or an attempt to make the
 * process allocate; refusing it is cheaper than buffering it.
 */
const MAX_BODY_BYTES = 64 * 1024

/* ------------------------------------------------------------ responses --- */

/**
 * Wait for the process-wide seed if this deck reports one, and never let it hold
 * a request: deck.ready() is documented to resolve even when seeding fails, and
 * this catch is the belt for a deck whose promise rejects anyway. A request that
 * arrives before the seed has finished must answer from what is on disk now, not
 * hang until the disk is done.
 */
async function settled(deck) {
  if (!deck || typeof deck.ready !== 'function') return
  try {
    await deck.ready()
  } catch {
    /* the route answers from whatever the directory holds */
  }
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(JSON.stringify(payload))
  return res
}

/** One handler's throw becomes a JSON 500 instead of a request that never ends. */
function guard(handler) {
  return (req, res) => {
    // The promise is returned so a test can await one call; the host ignores it.
    return Promise.resolve()
      .then(() => handler(req, res))
      .catch((error) => {
        try {
          sendJson(res, 500, {
            ok: false,
            error: { code: (error && error.code) || 'internal', message: messageOf(error) },
          })
        } catch {
          /* the response is already gone */
        }
      })
  }
}

/** GET and HEAD only; anything else answers 405 rather than scanning. */
function allowGet(handler) {
  return async (req, res) => {
    const method = String((req && req.method) || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '这条路由只用 GET' } }, { allow: 'GET, HEAD' })
      return
    }
    await handler(req, res)
  }
}

/** POST only; a GET on the write route answers 405 instead of reaching the deck. */
function allowPost(handler) {
  return async (req, res) => {
    const method = String((req && req.method) || 'GET').toUpperCase()
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '这条路由只用 POST' } }, { allow: 'POST' })
      return
    }
    await handler(req, res)
  }
}

/* --------------------------------------------------------------- payload --- */

/** Why the skills directory cannot be scanned, or undefined when it can. */
async function probeSkillsDir(skillsDir) {
  if (typeof skillsDir !== 'string' || skillsDir.length === 0) {
    return { code: 'no-skills-dir', message: '还没解析出技能目录，检查插件配置' }
  }
  let info
  try {
    info = await stat(skillsDir)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { code: 'skills-dir-missing', message: '数据目录里还没有 skills 文件夹，第一次播种会把它建出来' }
    }
    return { code: 'skills-dir-unreadable', message: '技能目录读不到：' + messageOf(error) }
  }
  if (!info.isDirectory()) {
    return { code: 'skills-dir-unreadable', message: '技能目录的位置上不是一个文件夹' }
  }
  return undefined
}

/**
 * The exact body GET /list answers with. A data-directory problem is reported
 * inside a 200 payload as `error`, never as a 5xx: the pane has to be able to
 * draw a readable notice instead of a blank screen.
 */
export async function buildListPayload(deck) {
  const payload = { ok: true, skills: [], hiddenSkills: [], skipped: [], dataDir: deck.dataDir, skillsDir: deck.skillsDir, hidden: [] }

  // A first request can arrive before the seed has filled the directory. Waiting for
  // it here is what makes "第一次 GET /list 就是三个技能" true by construction
  // rather than by luck.
  await settled(deck)

  let entries = []
  let names = []
  let skipped = []
  let panelState = { groups: [], skills: {} }
  if (typeof deck.overview === 'function') {
    // One scan answers everything: both halves of the list, the switched-off
    // names, and the folders that were refused with the reason why.
    let seen
    try {
      seen = await deck.overview()
    } catch (error) {
      payload.error = { code: 'list-failed', message: '扫描技能时出错：' + messageOf(error) }
      return payload
    }
    entries = Array.isArray(seen && seen.entries) ? seen.entries : []
    names = Array.isArray(seen && seen.hidden)
      ? seen.hidden.filter((name) => typeof name === 'string')
      : []
    skipped = Array.isArray(seen && seen.skipped) ? seen.skipped : []
    if (seen && seen.panel) panelState = seen.panel
  } else {
    // An older deck: names and the visible list only.
    try {
      if (typeof deck.hidden === 'function') {
        const raw = await deck.hidden()
        names = Array.isArray(raw) ? raw.filter((name) => typeof name === 'string') : []
      }
    } catch {
      // An unreadable hidden list must not blank the list.
    }
    try {
      const all = await deck.list({ includeHidden: true })
      entries = Array.isArray(all) ? all : []
    } catch (error) {
      payload.error = { code: 'list-failed', message: '扫描技能时出错：' + messageOf(error) }
      return payload
    }
  }

  payload.hidden = names
  payload.skipped = skipped
  payload.panel = panelState

  // Both halves in one round trip: the pane draws 已启用 and 已关闭 side by side,
  // so the switched-off rows need their own entries, not just their names.
  const blocked = new Set(names)
  payload.skills = entries.filter((entry) => !blocked.has(entry.name))
  payload.hiddenSkills = entries.filter((entry) => blocked.has(entry.name))

  const problem = await probeSkillsDir(payload.skillsDir)
  if (problem) payload.error = problem
  return payload
}

function listHandler(deck) {
  return async (req, res) => {
    const payload = await buildListPayload(deck)
    sendJson(res, 200, payload)
  }
}

/* --------------------------------------------------------------- check --- */

/**
 * The exact text a click puts in the composer: a slash command naming the
 * skill, plus a trailing newline so the line is finished rather than left mid
 * word. The command name *is* the skill's registered name, which is what the
 * host resolves a slash command against — so "能插进去" and "能加载到" are the
 * same string, and this function is the only place it is built.
 */
export function invocationFor(name) {
  const value = typeof name === 'string' ? name.trim() : ''
  return value.length === 0 ? '' : '/' + value + '\n'
}

/** The `name` query parameter, URL-decoded and trimmed. Missing reads as ''. */
function readName(req) {
  const url = String((req && req.url) || '')
  try {
    // A base is required to parse a relative request target; it never leaves here.
    const parsed = new URL(url, 'http://placeholder.invalid')
    const value = parsed.searchParams.get('name')
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

function badRequest(code, message, status = 400) {
  return { status, payload: { ok: false, error: { code, message } } }
}

/**
 * What GET /check answers with, decided without any HTTP involved:
 *   { status, payload }. A malformed request is a 400 (client bug); a skill that
 * cannot be read is a 200 whose payload says ok:false, so the pane draws a
 * notice instead of treating a normal "missing skill" as a server fault.
 */
export async function buildCheckPayload(deck, rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name.length === 0) {
    return badRequest('invalid-name', '缺了 name 参数，不知道要校验哪个技能')
  }
  // Same rule deck.js applies to folder names, so an absurd value never
  // reaches the filesystem at all.
  if (!isValidSkillName(name)) {
    return badRequest('invalid-name', '技能名「' + name + '」不合规：只能是字母、数字与中间的连字符')
  }

  // A throw here is a real fault and belongs to the 500 guard.
  const entry = await deck.get(name)
  if (!entry) {
    return {
      status: 200,
      payload: {
        ok: false,
        name,
        error: {
          code: 'skill-not-found',
          message: '技能「' + name + '」的正文读不到：它可能已被删除、改名或隐藏',
        },
      },
    }
  }

  const content = typeof entry.content === 'string' ? entry.content : ''
  return {
    status: 200,
    payload: {
      ok: true,
      name,
      invocation: invocationFor(name),
      description: typeof entry.description === 'string' ? entry.description : '',
      source: typeof entry.source === 'string' ? entry.source : '',
      origin: typeof entry.origin === 'string' ? entry.origin : '',
      // Body size, so the pane can say "读到了" without shipping the body itself.
      chars: content.length,
    },
  }
}

/* ---------------------------------------------------------------- detail --- */

/** Ceiling on the body we hand the pane. A SKILL.md past this is cut, not refused. */
const DETAIL_MAX_CHARS = 200000

/**
 * The full SKILL.md for one skill, for the detail sheet. Separate from /check,
 * which deliberately ships only the character count: a 300 KB booklet should not
 * ride along with every row render, but opening one is an explicit click.
 */
async function buildDetailPayload(deck, name) {
  if (!name) {
    return { status: 400, payload: { ok: false, error: { code: 'invalid-name', message: '需要一个技能名' } } }
  }
  let entry = null
  try {
    entry = await deck.get(name)
  } catch (error) {
    return {
      status: 500,
      payload: { ok: false, error: { code: 'read-failed', message: '读取技能失败：' + messageOf(error) } },
    }
  }
  if (!entry) {
    return {
      status: 404,
      payload: {
        ok: false,
        error: { code: 'missing', message: '技能「' + name + '」读不到：它可能已被删除、改名或隐藏' },
      },
    }
  }
  const content = typeof entry.content === 'string' ? entry.content : ''
  const truncated = content.length > DETAIL_MAX_CHARS
  return {
    status: 200,
    payload: {
      ok: true,
      name,
      description: typeof entry.description === 'string' ? entry.description : '',
      source: typeof entry.source === 'string' ? entry.source : '',
      origin: typeof entry.origin === 'string' ? entry.origin : '',
      chars: content.length,
      truncated,
      body: truncated ? content.slice(0, DETAIL_MAX_CHARS) : content,
    },
  }
}

function detailHandler(deck) {
  return async (req, res) => {
    const result = await buildDetailPayload(deck, readName(req))
    sendJson(res, result.status, result.payload)
  }
}

function checkHandler(deck) {
  return async (req, res) => {
    const result = await buildCheckPayload(deck, readName(req))
    sendJson(res, result.status, result.payload)
  }
}

/* --------------------------------------------------------------- hidden --- */

/**
 * The whole request body as text. `for await` covers a real IncomingMessage, and
 * the `req.body` branch keeps a host that pre-parses from confusing us. An
 * oversized body is refused as soon as it crosses the cap, not buffered first.
 */
async function readBody(req) {
  const preset = req && typeof req === 'object' ? req.body : undefined
  if (preset !== undefined && preset !== null) {
    if (typeof preset === 'string') return preset
    if (Buffer.isBuffer(preset)) return preset.toString('utf8')
    if (typeof preset === 'object') return JSON.stringify(preset)
  }
  if (!req || typeof req[Symbol.asyncIterator] !== 'function') return ''
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(typeof chunk === 'string' ? chunk : String(chunk), 'utf8')
    total += bytes.length
    if (total > MAX_BODY_BYTES) {
      const error = new Error('请求体超过 ' + MAX_BODY_BYTES + ' 字节上限')
      error.code = 'body-too-large'
      throw error
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function describeValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '一个数组'
  return typeof value
}

/**
 * What POST /hidden answers with, decided without any HTTP involved:
 *   { status, payload }.
 *
 * Refusals are explicit, never a cheerful ok:true:
 *   400 invalid-body / invalid-name / invalid-hidden   the client got it wrong
 *   404 skill-not-found                                there is nothing to switch
 *   200 ok:true + the new hidden list + the re-scanned deck list
 *
 * A 404 rather than "ok, hidden" for an unknown name: the hidden list is a
 * persistent record, and quietly writing a name that names nothing would make it
 * lie to whoever reads it next.
 */
export async function buildHiddenPayload(deck, rawBody) {
  const text = typeof rawBody === 'string' ? rawBody : ''
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return badRequest('invalid-body', '请求体不是 JSON，需要 {"name": "技能名", "hidden": true|false}')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return badRequest('invalid-body', '请求体得是一个 JSON 对象，形如 {"name": "技能名", "hidden": true}')
  }

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (name.length === 0) {
    return badRequest('invalid-name', '缺了 name，不知道要关掉哪个技能')
  }
  if (!isValidSkillName(name)) {
    return badRequest('invalid-name', '技能名「' + name + '」不合规：只能是字母、数字与中间的连字符')
  }
  if (typeof body.hidden !== 'boolean') {
    return badRequest('invalid-hidden', 'hidden 必须是 true 或 false，收到的是 ' + describeValue(body.hidden))
  }

  // The name has to name something on disk. deck.get() answers "missing" for a
  // skill that is merely switched off, so existence is asked of the folder
  // itself — and that question belongs to deck.js, which is the only place that
  // knows a skill folder is <skillsDir>/<name>/SKILL.md. A deck without the
  // capability is taken at its word: it either has no such gate or will fail on
  // the write, and inventing a path here would be the duplication this avoids.
  const present = typeof deck.has === 'function' ? await deck.has(name) : true
  if (!present) {
    return badRequest(
      'skill-not-found',
      '技能目录里没有「' + name + '」：它可能已被删除或改名，没有可以开关的东西',
      404,
    )
  }

  // A throw here is a real fault (state.json unwritable) and belongs to the 500 guard.
  const names = await deck.setHidden(name, body.hidden)
  const blocked = new Set(Array.isArray(names) ? names : [])
  const payload = { ok: true, name, hidden: Array.from(blocked) }
  try {
    // Both halves come back, not just the visible one: the pane moves the row
    // between sections from this response, so it must know which section it
    // lands in without a second round trip.
    const all = await deck.list({ includeHidden: true })
    const entries = Array.isArray(all) ? all : []
    payload.skills = entries.filter((entry) => !blocked.has(entry.name))
    payload.hiddenSkills = entries.filter((entry) => blocked.has(entry.name))
  } catch {
    // The switch already landed; a failed re-scan is the pane's to retry.
  }
  return { status: 200, payload }
}


/**
 * Panel-only state: groups and notes. It never touches a skill file, so a bad
 * payload can only arrange the list badly, never break a skill.
 */
export async function buildPanelPayload(deck, rawBody) {
  if (typeof deck.savePanel !== 'function') {
    return { status: 500, payload: { ok: false, error: { code: 'no-panel', message: '这个宿主版本不支持面板分组' } } }
  }
  let body
  try {
    body = JSON.parse(typeof rawBody === 'string' ? rawBody : '')
  } catch {
    return { status: 400, payload: { ok: false, error: { code: 'invalid-body', message: '请求体不是 JSON' } } }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, payload: { ok: false, error: { code: 'invalid-body', message: '请求体得是 JSON 对象' } } }
  }
  if (body.groups !== undefined && !Array.isArray(body.groups)) {
    return { status: 400, payload: { ok: false, error: { code: 'invalid-groups', message: 'groups 必须是数组' } } }
  }
  if (body.skills !== undefined && (typeof body.skills !== 'object' || body.skills === null || Array.isArray(body.skills))) {
    return { status: 400, payload: { ok: false, error: { code: 'invalid-skills', message: 'skills 必须是对象' } } }
  }
  const saved = await deck.savePanel({ groups: body.groups || [], skills: body.skills || {} })
  return { status: 200, payload: { ok: true, panel: saved } }
}

function panelHandler(deck) {
  return async (req, res) => {
    let raw
    try {
      raw = await readBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: { code: (error && error.code) || 'body-unreadable', message: messageOf(error) } })
      return
    }
    const result = await buildPanelPayload(deck, raw)
    sendJson(res, result.status, result.payload)
  }
}

function hiddenHandler(deck) {
  return async (req, res) => {
    let raw
    try {
      raw = await readBody(req)
    } catch (error) {
      sendJson(res, 400, {
        ok: false,
        error: { code: (error && error.code) || 'body-unreadable', message: messageOf(error) },
      })
      return
    }
    const result = await buildHiddenPayload(deck, raw)
    sendJson(res, result.status, result.payload)
  }
}

/* -------------------------------------------------------------- restore --- */

/**
 * What POST /restore answers with, decided without any HTTP involved:
 *   { status, payload }.
 *
 * The whole body of this route is "call the one function that only fills gaps".
 * deck.seed() copies a package template into the data dir *only when nothing
 * already sits at that name*, so restoring cannot overwrite an edited skill and
 * cannot touch a hand-made one — those two guarantees live in deck.js, and this
 * route deliberately re-implements none of them.
 *
 * The seed result rides back verbatim (ok / seeded / skipped / failed, failed
 * carrying { name, reason } per entry) and the re-scanned list is appended, so
 * the pane repaints from the same response instead of racing a second read.
 * A failed re-scan leaves `skills` out rather than inventing an empty list:
 * "还没有" and "不知道" are different answers.
 */
export async function buildRestorePayload(deck) {
  if (!deck || typeof deck.seed !== 'function') {
    return {
      status: 500,
      payload: {
        ok: false,
        error: { code: 'seed-unavailable', message: '这个 deck 没有恢复出厂的入口：deck.seed 不可用' },
      },
    }
  }

  // Let the startup seed finish first: two seed runs at once would race the same
  // staging directories, and the second one is what this route was asked for.
  await settled(deck)

  // A throw here is a real fault (unreadable template dir is already folded into
  // failed by deck.js) and belongs to the 500 guard.
  const result = await deck.seed()
  const payload = result && typeof result === 'object' && !Array.isArray(result)
    ? { ...result }
    : {
        ok: false,
        seeded: [],
        skipped: [],
        failed: [{ name: '', reason: 'seed() 没有返回结果对象' }],
      }

  try {
    payload.skills = await deck.list()
  } catch {
    // The restore already happened; the pane's own 刷新 can retry the scan.
  }
  return { status: 200, payload }
}

function restoreHandler(deck) {
  return async (req, res) => {
    // This route takes no parameters. The body is still drained so a keep-alive
    // connection is not left half-read — and an oversized one is ignored rather
    // than turned into a refusal, because nothing in it could change the outcome.
    try {
      await readBody(req)
    } catch {
      /* unreadable body: still restore, it has nothing to say about it */
    }
    const result = await buildRestorePayload(deck)
    sendJson(res, result.status, result.payload)
  }
}

/* --------------------------------------------------------------- routes --- */

/**
 * Open one directory with the OS file manager, on the Host process.
 *
 * The path must sit inside the deck's own data directory: the client only ever
 * names skills the deck itself lists, so anything else is a probing attempt and
 * is refused. The opener is the platform file manager — `explorer <dir>` on
 * Windows, `open <dir>` on macOS, `xdg-open <dir>` on Linux — spawned detached,
 * so a slow file manager never holds the HTTP response.
 */
function openDirHandler(deck) {
  return async (req, res) => {
    const body = await readBody(req)
    let requested = ''
    try {
      const parsed = JSON.parse(String(body || '{}'))
      if (typeof parsed.path === 'string') requested = parsed.path
    } catch {
      /* malformed body answers below */
    }
    const dataDir = deck && typeof deck.dataDir === 'string' ? resolve(deck.dataDir) : ''
    const target = requested ? resolve(requested) : ''
    const inside = dataDir !== ''
      && target !== ''
      && (target === dataDir || target.startsWith(dataDir + sep) || target.startsWith(dataDir + '/'))
    if (!inside) {
      sendJson(res, 403, { ok: false, error: { code: 'path-outside', message: '只允许打开技能数据目录里的路径' } })
      return
    }
    let info
    try {
      info = await stat(target)
    } catch {
      sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '目录不存在：' + target } })
      return
    }
    if (!info.isDirectory()) {
      sendJson(res, 400, { ok: false, error: { code: 'not-directory', message: '这个路径不是目录' } })
      return
    }
    const command = process.platform === 'win32'
      ? { file: 'explorer.exe', args: [target] }
      : process.platform === 'darwin'
        ? { file: 'open', args: [target] }
        : { file: 'xdg-open', args: [target] }
    try {
      const child = spawn(command.file, command.args, { detached: true, stdio: 'ignore' })
      child.unref()
      child.once('error', () => { /* the response has already answered; a launch failure surfaces as nothing opened */ })
      sendJson(res, 200, { ok: true, opened: true, path: target })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: { code: 'spawn-failed', message: messageOf(error) } })
    }
  }
}

/**
 * Mount this plugin's HTTP routes on a scope that has `webServer`. Returns the
 * disposers so a scope teardown unregisters them again.
 */
export function applyWebRoutes(scope, deck) {
  if (!scope || typeof scope !== 'object') return []
  const webServer = scope.webServer
    || (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
  if (!webServer || typeof webServer.register !== 'function') return []

  const disposers = []
  const mount = (path, handler, label) => {
    const run = () => {
      const dispose = webServer.register({ kind: 'exact', path, handler: guard(handler) })
      return typeof dispose === 'function' ? dispose : () => {}
    }
    if (typeof scope.effect === 'function') {
      const dispose = scope.effect(run, label)
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      return
    }
    disposers.push(run())
  }

  mount(LIST_PATH, allowGet(listHandler(deck)), 'altria-prompt-deck: list route')
  mount(CHECK_PATH, allowGet(checkHandler(deck)), 'altria-prompt-deck: check route')
  mount(DETAIL_PATH, allowGet(detailHandler(deck)), 'altria-prompt-deck: detail route')
  mount(HIDDEN_PATH, allowPost(hiddenHandler(deck)), 'altria-prompt-deck: hidden route')
  mount(PANEL_PATH, allowPost(panelHandler(deck)), 'altria-prompt-deck: panel route')
  mount(RESTORE_PATH, allowPost(restoreHandler(deck)), 'altria-prompt-deck: restore route')
  mount(OPEN_DIR_PATH, allowPost(openDirHandler(deck)), 'altria-prompt-deck: open-dir route')
  return disposers
}

