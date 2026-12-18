/**
 * Host logic of the GikF prompt deck.
 *
 * One entry, one door: createDeck({ dataDir }) returns the only surface
 * anything outside this module is allowed to touch. Every read, write and
 * filter goes through it, so the whole thing is testable against a throwaway
 * temporary directory without a DSH runtime.
 *
 * Layout it owns:
 *   <dataDir>/skills/<skill-name>/SKILL.md   the skills themselves — the truth
 *   <dataDir>/state.json                     hidden/panel/usage/pairings state
 *
 * 纯目录模型：数据目录是技能的唯一来源。没有出厂模板、没有播种；AI 或用户
 * 把带 SKILL.md 的文件夹放进 skills/ 即完成导入，删掉即卸载。
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const PROVIDER_NAME = 'altria-prompt-deck'

/** Fixed sort weight; the provider carries no ordering semantics of its own. */
export const RANK = 350

/** <home>/.dsh/altria-prompt-deck — overridable through the plugin config. */
export const DEFAULT_DATA_DIR = join(homedir(), '.dsh', 'altria-prompt-deck')

/** 恒为 custom：目录里的一切都是用户（或替用户的 AI）亲手放的。 */
export const SOURCE_BUNDLED = 'bundled'
export const SOURCE_CUSTOM = 'custom'

/** Cap on one SKILL.md; anything larger is skipped rather than slurped. */
export const MAX_SKILL_BYTES = 1024 * 1024

const SKILL_FILE = 'SKILL.md'
const STATE_FILE = 'state.json'
const SKILLS_DIR = 'skills'
const DEFAULT_ORDER = 999
const TAG = '[altria-prompt-deck] '

/**
 * One error, one line. Both the host half and the HTTP layer quote errors into
 * their messages, and there is exactly one wording for that — this one.
 */
export function messageOf(error) {
  return String((error && error.message) || error || '未知错误')
}

/** DSH skill-name rule: a letter or digit to start, single hyphens between
 *  segments, Chinese allowed (\p{L} covers CJK). */
const SKILL_NAME_RE = /^[\p{L}0-9]+(?:-[\p{L}0-9]+)*$/u
const SKILL_NAME_ASCII_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i

export function isValidSkillName(name) {
  const value = typeof name === 'string' ? name : ''
  if (value.length === 0) return false
  try {
    return SKILL_NAME_RE.test(value)
  } catch {
    return SKILL_NAME_ASCII_RE.test(value)
  }
}

/** Split a SKILL.md into its frontmatter block and its body. */
export function parseSkillDocument(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return null
  return { front: match[1], body: text.slice(match[0].length).replace(/^\r?\n/, '').trim() }
}

/** One frontmatter field, quotes stripped. */
export function frontField(front, key) {
  const pattern = new RegExp('^\\s*' + key.replace(/-/g, '\\-') + '\\s*:\\s*(.*)$', 'm')
  const match = front.match(pattern)
  if (!match) return undefined
  let value = match[1].trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) value = value.slice(1, -1)
  }
  return value.trim()
}

function frontBool(front, key) {
  const value = frontField(front, key)
  if (value === undefined) return undefined
  const lower = value.toLowerCase()
  if (['true', 'yes', 'on', '1'].includes(lower)) return true
  if (['false', 'no', 'off', '0'].includes(lower)) return false
  return undefined
}

/**
 * order is a whole number or nothing at all. The entire value has to be an
 * integer once surrounding blanks are dropped: '3abc' and '7.5' are someone's
 * typo, not an order of 3 or 7, so they fall back to the tail weight instead of
 * silently jumping the queue.
 */
function frontOrder(front) {
  const value = frontField(front, 'order')
  if (value === undefined) return DEFAULT_ORDER
  const text = String(value).trim()
  if (!/^[+-]?\d+$/.test(text)) return DEFAULT_ORDER
  const parsed = Number.parseInt(text, 10)
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_ORDER
}

/** One line, whatever the frontmatter wrapped it into. */
function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

export function createDeck(options = {}) {
  const dataDir = typeof options.dataDir === 'string' && options.dataDir.length > 0
    ? resolve(options.dataDir)
    : DEFAULT_DATA_DIR
  const skillsDir = join(dataDir, SKILLS_DIR)
  const statePath = join(dataDir, STATE_FILE)
  const logger = options.logger && typeof options.logger.warn === 'function' ? options.logger : console
  const warn = (line) => {
    try {
      logger.warn(TAG + line)
    } catch {}
  }

  /* ------------------------------------------------------------- state --- */

  /** state.json, or {} when it is missing or unreadable. Never throws. */
  async function readState() {
    let raw
    try {
      raw = await readFile(statePath, 'utf8')
    } catch {
      return {}
    }
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      warn('state.json 解析失败，按空状态处理')
      return {}
    }
  }

  async function writeState(state) {
    await mkdir(dataDir, { recursive: true })
    const { seeded, seedVersion, seedFingerprint, ...clean } = state || {}
    await writeFile(statePath, JSON.stringify(clean, null, 2) + '\n', 'utf8')
  }

  /** Names on the hidden list; switching a skill off never moves a file. */
  async function hidden() {
    return stringList((await readState()).hidden)
  }

  /** Add or remove one name from the hidden list; returns the new list. */
  async function setHidden(name, flag = true) {
    const target = typeof name === 'string' ? name.trim() : ''
    if (target.length === 0) throw new Error('setHidden 需要一个技能名')
    const state = await readState()
    const current = stringList(state.hidden)
    const shouldHide = flag !== false
    const next = shouldHide
      ? (current.includes(target) ? current.slice() : [...current, target])
      : current.filter((item) => item !== target)
    const changed = next.length !== current.length || next.some((item, index) => item !== current[index])
    if (changed) await writeState({ ...state, hidden: next })
    return next
  }

  /* ------------------------------------------------------------- panel --- */

  /**
   * Panel-only bookkeeping: groups and per-skill notes. It is display state, not
   * skill state — nothing here changes what the skill is, where it lives, or
   * whether it loads. Stored next to the hidden list so a panel change is one
   * small write, and so it survives a restart.
   */
  function normalizePanel(raw) {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const groups = (Array.isArray(value.groups) ? value.groups : [])
      .filter((group) => group && typeof group === 'object')
      .map((group) => ({
        id: typeof group.id === 'string' ? group.id : '',
        name: typeof group.name === 'string' ? group.name : '',
      }))
      .filter((group) => group.id.length > 0)
    const skills = {}
    const source = value.skills && typeof value.skills === 'object' && !Array.isArray(value.skills)
      ? value.skills
      : {}
    for (const name of Object.keys(source)) {
      const entry = source[name]
      if (!entry || typeof entry !== 'object') continue
      const note = typeof entry.note === 'string' ? entry.note : ''
      const group = typeof entry.group === 'string' ? entry.group : ''
      if (note.length === 0 && group.length === 0) continue
      skills[name] = { group, note }
    }
    // 搭配：命名组合 + 有序成员。成员 note 空 = 显示 frontmatter role，有值 = 覆盖。
    const pairings = (Array.isArray(value.pairings) ? value.pairings : [])
      .filter((pairing) => pairing && typeof pairing === 'object')
      .map((pairing) => ({
        id: typeof pairing.id === 'string' ? pairing.id : '',
        name: typeof pairing.name === 'string' ? pairing.name : '',
        members: (Array.isArray(pairing.members) ? pairing.members : [])
          .filter((member) => member && typeof member === 'object' && typeof member.name === 'string')
          .map((member) => ({ name: member.name, note: typeof member.note === 'string' ? member.note : '' })),
      }))
      .filter((pairing) => pairing.id.length > 0)
    // UI 记忆：上次选中的分组与排序态，面板打开时恢复（T7）。
    const uiRaw = value.ui && typeof value.ui === 'object' && !Array.isArray(value.ui) ? value.ui : {}
    const ui = {
      activeGroup: typeof uiRaw.activeGroup === 'string' ? uiRaw.activeGroup : '',
      sortMode: ['group', 'recent', 'often'].includes(uiRaw.sortMode) ? uiRaw.sortMode : '',
    }
    return { groups, skills, pairings, ui }
  }

  async function panel() {
    return normalizePanel((await readState()).panel)
  }

  /** Replace the whole panel state; the caller sends what it wants kept. */
  async function savePanel(next) {
    const state = await readState()
    const clean = normalizePanel(next)
    await writeState({ ...state, panel: clean })
    return clean
  }

  /* ------------------------------------------------------------- usage --- */

  /**
   * Per-skill usage counters: count + lastUsed. 只为真实发生过的插入记账——
   * 数据从 side write 进 state.json，读列表时随 overview 带回。没记录的技能
   * 不出现在映射里（「没用过」是客户端由缺席推断的，不占存储）。
   */
  function normalizeUsage(raw) {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const out = {}
    for (const name of Object.keys(value)) {
      const entry = value[name]
      if (!entry || typeof entry !== 'object') continue
      const count = Number(entry.count)
      const lastUsed = typeof entry.lastUsed === 'string' ? entry.lastUsed : ''
      if (!Number.isFinite(count) || count <= 0) continue
      out[name] = { count: Math.floor(count), lastUsed }
    }
    return out
  }

  /** 纯读：一个技能的用量，没有记录就是 { count: 0, lastUsed: '' }。 */
  async function usageOf(name) {
    const usage = normalizeUsage((await readState()).usage)
    const hit = usage[name]
    return hit ? { count: hit.count, lastUsed: hit.lastUsed } : { count: 0, lastUsed: '' }
  }

  /** 记一次真实插入：count +1，lastUsed 刷成当下。未知名抛错。 */
  async function recordUsage(name) {
    const target = typeof name === 'string' ? name.trim() : ''
    if (!isValidSkillName(target) || !(await has(target))) {
      throw new Error('recordUsage：没有这个技能「' + String(target || '') + '」')
    }
    const state = await readState()
    const usage = normalizeUsage(state.usage)
    const hit = usage[target] || { count: 0, lastUsed: '' }
    usage[target] = { count: hit.count + 1, lastUsed: new Date().toISOString() }
    await writeState({ ...state, usage })
    return usage[target]
  }

  /* -------------------------------------------------------------- scan --- */

  /** A readdir entry under root that is a directory, following symlinks that point at one. */
  async function isSkillDirectory(entry, root = skillsDir) {
    if (entry.isDirectory()) return true
    if (!entry.isSymbolicLink()) return false
    try {
      return (await stat(join(root, entry.name))).isDirectory()
    } catch {
      return false
    }
  }

  /**
   * frontmatter → the one internal shape every reader hands to toEntry(). Both
   * the directory scan and get() go through here, so the two can never disagree
   * about a field: one reads a folder, the other a path, and the mapping is the
   * same function.
   */
  function skillFromFront(front, place) {
    return {
      name: place.name,
      description: oneLine(frontField(front, 'description')),
      order: frontOrder(front),
      whenToUse: frontField(front, 'whenToUse'),
      // T8：搭配里成员的角色说明，AI 一次性为存量技能补全的可选字段。
      role: oneLine(frontField(front, 'role')),
      invocation: {
        modelInvocable: frontBool(front, 'disable-model-invocation') !== true,
        userInvocable: frontBool(front, 'user-invocable') !== false,
      },
      directory: place.directory,
      path: place.path,
    }
  }

  /**
   * The entry file of one skill directory. SKILL.md is the convention; a folder
   * exported from elsewhere usually carries its own name instead, and a folder
   * with exactly one markdown file in it means that one. Anything without a
   * single unambiguous entry answers '', and the caller reports why.
   */
  async function entryFileOf(dirName, directory) {
    try {
      if ((await stat(join(directory, SKILL_FILE))).isFile()) return join(directory, SKILL_FILE)
    } catch {
      // no SKILL.md — fall through to the forgiving lookups
    }
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return ''
    }
    const candidates = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (entry.name.startsWith('.')) continue
      if (!/\.md$/i.test(entry.name)) continue
      candidates.push(entry.name)
    }
    const own = candidates.find((name) => name.slice(0, -3) === dirName)
    if (own) return join(directory, own)
    return candidates.length === 1 ? join(directory, candidates[0]) : ''
  }

  /** Read + parse one skill directory. Returns { ok, skill } or { ok, reason }. */
  async function readSkillDir(dirName) {
    const directory = join(skillsDir, dirName)
    const mdPath = await entryFileOf(dirName, directory)
    if (!mdPath) {
      warn('skip ' + dirName + ': 里面没有 SKILL.md，也没有唯一的一个 .md')
      return { ok: false, reason: '里面没有 SKILL.md，也没有唯一的一个 .md' }
    }
    let info
    try {
      info = await stat(mdPath)
    } catch {
      warn('skip ' + dirName + ': 读不到入口文件')
      return { ok: false, reason: '读不到入口文件' }
    }
    if (!info.isFile()) {
      warn('skip ' + dirName + ': 入口不是文件')
      return { ok: false, reason: '入口不是文件' }
    }
    if (info.size > MAX_SKILL_BYTES) {
      warn('skip ' + dirName + ': 超过 ' + MAX_SKILL_BYTES + ' 字节上限')
      return { ok: false, reason: '超过 ' + MAX_SKILL_BYTES + ' 字节上限' }
    }
    let raw
    try {
      raw = await readFile(mdPath, 'utf8')
    } catch (error) {
      warn('skip ' + dirName + ': 读不到入口文件 (' + String((error && error.message) || error) + ')')
      return { ok: false, reason: '读不到入口文件' }
    }
    const parsed = parseSkillDocument(raw)
    if (!parsed) {
      warn('skip ' + dirName + ': 缺 frontmatter')
      return { ok: false, reason: '缺 frontmatter（开头要有 --- 包起来的 name / description）' }
    }
    // The name comes from the frontmatter when it has one: a folder dragged in
    // from elsewhere is often named for the person who made it, not for the
    // skill. The directory name is only the fallback.
    const declared = frontField(parsed.front, 'name')
    const name = isValidSkillName(declared)
      ? declared
      : (isValidSkillName(dirName) ? dirName : '')
    if (!name) {
      warn('skip ' + dirName + ': 名字不合规「' + String(declared || dirName) + '」')
      return {
        ok: false,
        reason: '名字不合规「' + String(declared || dirName) + '」：只能字母、数字与中间的连字符',
      }
    }
    // frontmatter name 与目录名不一致时按 name 列出：目录只是容器，名字以
    // SKILL.md 声明的为准（这就是 07 的冲突检测要标记的情况）。
    if (declared && declared !== dirName) {
      warn('list ' + dirName + ': frontmatter name「' + declared + '」与目录名不同，按 name 列出')
    }
    // A missing description is not a reason to disappear from the list: the
    // spec's skip list is about the folder and the name, so a hand-made skill
    // whose author forgot the line still shows up — with an empty one-liner and
    // a warn pointing at the file.
    if (!frontField(parsed.front, 'description')) {
      warn('keep ' + dirName + ': frontmatter 缺 description，列表里描述留空')
    }
    return { ok: true, skill: skillFromFront(parsed.front, { name, directory, path: mdPath }) }
  }

  /**
   * The provider-facing entry: everything a skill consumer needs to list it.
   * 纯目录模型：没有来源三态，`source` 恒为 custom，origin 字段删除。
   */
  function toEntry(skill) {
    return {
      name: skill.name,
      description: skill.description,
      invocation: skill.invocation,
      source: SOURCE_CUSTOM,
      provider: PROVIDER_NAME,
      rank: RANK,
      order: skill.order,
      ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
      ...(skill.role ? { role: skill.role } : {}),
      // T7：description 太短（<20 字）标出来——AI 按描述选技能，一行半句话
      // 选不中它。黄点只在列表上提醒，不影响注册。
      descShort: String(skill.description || '').length < 20,
      locator: { path: skill.path, directory: skill.directory },
      resourceBase: { kind: 'directory', path: skill.directory },
      path: skill.path,
    }
  }

  /**
   * Every skill directory, usable or not. The rejected ones come back with the
   * reason they were rejected: silently dropping a folder a person just put
   * there reads as "the plugin is broken", so the pane can say what is wrong.
   */
  async function scanDetailed() {
    let entries
    try {
      entries = await readdir(skillsDir, { withFileTypes: true })
    } catch {
      return { skills: [], skipped: [] }
    }
    const skills = []
    const skipped = []
    for (const entry of entries) {
      const dirName = entry.name
      if (dirName.startsWith('.')) continue
      if (!(await isSkillDirectory(entry))) continue
      const result = await readSkillDir(dirName)
      if (result && result.ok) skills.push(result.skill)
      else skipped.push({ dir: dirName, reason: String((result && result.reason) || '读不出来') })
    }
    return { skills, skipped }
  }

  /** Every usable skill directory, before any filtering or ordering. */
  async function scan() {
    return (await scanDetailed()).skills
  }

  /**
   * Everything one scan can answer: the entries in display order, the hidden
   * names, and the directories that were skipped with why.
   */
  async function overview() {
    const { skills, skipped } = await scanDetailed()
    const state = await readState()
    const hidden = stringList(state.hidden)
    const ordered = skills
      .slice()
      .sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name))
    // Two folders can declare the same name (a renamed copy plus the original).
    // List the first and say which was dropped: one name, one row.
    const entries = []
    const listed = new Map()
    for (const skill of ordered) {
      const kept = listed.get(skill.name)
      if (kept !== undefined) {
        warn('list ' + skill.name + ': 已有同名的「' + kept + '」，跳过「' + skill.directory + '」；删掉多余的那个目录')
        continue
      }
      listed.set(skill.name, skill.directory)
      entries.push(toEntry(skill))
    }
    return { entries, hidden, skipped, panel: normalizePanel(state.panel), usage: normalizeUsage(state.usage) }
  }

  /** Skills in display order. Switched-off ones are dropped unless asked for. */
  async function list(options = {}) {
    const { entries, hidden } = await overview()
    if (options && options.includeHidden) return entries
    const blocked = new Set(hidden)
    return entries.filter((entry) => !blocked.has(entry.name))
  }

  /** One skill's body. Unknown, hidden or deleted yields undefined, never a throw. */
  async function get(candidate) {
    const name = typeof candidate === 'string' ? candidate : candidate && candidate.name
    if (!isValidSkillName(name)) return undefined
    const state = await readState()
    if (stringList(state.hidden).includes(name)) return undefined
    const locator = candidate && typeof candidate === 'object' ? candidate.locator : undefined
    const mdPath = locator && typeof locator.path === 'string' && locator.path.length > 0
      ? locator.path
      : (candidate && typeof candidate.path === 'string' && candidate.path.length > 0
        ? candidate.path
        : join(skillsDir, name, SKILL_FILE))
    let raw
    try {
      raw = await readFile(mdPath, 'utf8')
    } catch {
      return undefined
    }
    const parsed = parseSkillDocument(raw)
    if (!parsed) return undefined
    if (frontField(parsed.front, 'name') !== name) return undefined
    const skill = skillFromFront(parsed.front, {
      name,
      directory: locator && typeof locator.directory === 'string' ? locator.directory : dirname(mdPath),
      path: mdPath,
    })
    return { ...toEntry(skill), content: parsed.body }
  }

  /** Is there a SKILL.md at <skillsDir>/<name>/? The folder layout stays in here. */
  async function has(name) {
    if (!isValidSkillName(name)) return false
    try {
      return (await stat(join(skillsDir, name, SKILL_FILE))).isFile()
    } catch {
      return false
    }
  }

  /**
   * 纯目录模型下没有启动播种：ready() 退化为一个已完成的 promise，调用方
   * （宿主启动与 GET /list）的等待语义保持不变。
   */
  function ready() {
    return Promise.resolve()
  }

  return { list, overview, get, ready, has, setHidden, hidden, panel, savePanel, recordUsage, usageOf, dataDir, skillsDir, statePath }
}

/** The DSH skills-service provider this deck answers with. */
export function createProvider(deck) {
  return {
    name: PROVIDER_NAME,
    list: (listOptions) => deck.list(listOptions),
    get: (candidate, getOptions) => deck.get(candidate, getOptions),
  }
}
