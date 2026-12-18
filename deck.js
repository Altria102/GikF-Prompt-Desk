/**
 * Host logic of the Altria prompt deck.
 *
 * One entry, one door: createDeck({ dataDir, templateDir }) returns the only
 * surface anything outside this module is allowed to touch. Every read, write,
 * seed and filter goes through it, so the whole thing is testable against a
 * throwaway temporary directory without a DSH runtime.
 *
 * Layout it owns:
 *   <dataDir>/skills/<skill-name>/SKILL.md   the skills themselves — the truth
 *   <dataDir>/state.json                     hidden list + seed fingerprints
 *
 * Two roots, both overridable through the plugin config:
 *   dataDir      <home>/.dsh/altria-prompt-deck — never the global skills dir
 *   templateDir  <package>/skills — read once by seed, never at list time
 */
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Package root, resolved from this module — never a hard-coded path. */
const HERE = dirname(fileURLToPath(import.meta.url))

export const PROVIDER_NAME = 'altria-prompt-deck'

/** Fixed sort weight; the provider carries no ordering semantics of its own. */
export const RANK = 350

/** <home>/.dsh/altria-prompt-deck — overridable through the plugin config. */
export const DEFAULT_DATA_DIR = join(homedir(), '.dsh', 'altria-prompt-deck')

/** <package>/skills — the factory templates the seed copies from. */
export const DEFAULT_TEMPLATE_DIR = join(HERE, 'skills')

/** Source mark a skill entry can carry: shipped by the package, or hand-placed. */
export const SOURCE_BUNDLED = 'bundled'
export const SOURCE_CUSTOM = 'custom'

/**
 * Where a skill came from — the pane's three-state badge. `source` stays
 * two-valued for every consumer (issue #16, option A); `origin` is the only
 * place that says "came with the package, but you changed it".
 */
export const ORIGIN_BUNDLED = 'bundled'
export const ORIGIN_EDITED = 'edited'
export const ORIGIN_CUSTOM = 'custom'

/** Cap on one SKILL.md; anything larger is skipped rather than slurped. */
export const MAX_SKILL_BYTES = 1024 * 1024

const SKILL_FILE = 'SKILL.md'
const STATE_FILE = 'state.json'
const SKILLS_DIR = 'skills'
const DEFAULT_ORDER = 999
/** Bumped when the shape of what seed() records in state.json changes. */
const SEED_VERSION = 1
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
function frontField(front, key) {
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
  const templateDir = typeof options.templateDir === 'string' && options.templateDir.length > 0
    ? resolve(options.templateDir)
    : DEFAULT_TEMPLATE_DIR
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
    await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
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
    return { groups, skills }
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

  /** Read + parse one skill directory under root. Returns { ok, skill } or { ok, reason }. */
  async function readSkillDir(dirName, root = skillsDir, strict = false) {
    const directory = join(root, dirName)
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
    // Shipped templates must be internally consistent: a package whose folder
    // says one thing and whose frontmatter says another is a packaging bug, not
    // a skill. Hand-placed folders are only warned about, so a folder dragged in
    // from elsewhere still shows up under the name it declares.
    if (strict && declared && declared !== dirName) {
      warn('skip ' + dirName + ': 模板 frontmatter name「' + declared + '」与目录名不一致')
      return { ok: false, reason: '模板 frontmatter name 与目录名不一致' }
    }
    if (!strict && declared && declared !== dirName) {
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
   * `source` keeps its two-value meaning; `origin` carries the three-state
   * answer the badge draws.
   */
  function toEntry(skill, origin) {
    return {
      name: skill.name,
      description: skill.description,
      invocation: skill.invocation,
      source: origin === ORIGIN_CUSTOM ? SOURCE_CUSTOM : SOURCE_BUNDLED,
      origin,
      provider: PROVIDER_NAME,
      rank: RANK,
      order: skill.order,
      ...(skill.whenToUse ? { whenToUse: skill.whenToUse } : {}),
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
   * Where a skill came from, decided by content rather than by a record of what
   * seed() once copied — the badge's three states:
   *
   *   ORIGIN_BUNDLED  the package ships this name and SKILL.md is byte-for-byte it
   *   ORIGIN_EDITED   the package ships this name and SKILL.md has been changed
   *   ORIGIN_CUSTOM   the package does not ship this name at all
   *
   * Only SKILL.md is compared: editing a references/ file, adding or removing
   * other files leaves the badge at bundled (issue #16, rule (a)). A missing
   * template dir answers custom for everything and never throws — state.json is
   * not consulted, so losing it cannot turn every factory skill into a
   * hand-made one.
   */
  async function originOf(name, mdPath) {
    if (!isValidSkillName(name)) return ORIGIN_CUSTOM
    let shipped
    try {
      shipped = await readFile(join(templateDir, name, SKILL_FILE))
    } catch {
      return ORIGIN_CUSTOM
    }
    let own
    try {
      own = await readFile(mdPath || join(skillsDir, name, SKILL_FILE))
    } catch {
      return ORIGIN_CUSTOM
    }
    return shipped.equals(own) ? ORIGIN_BUNDLED : ORIGIN_EDITED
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
    // Two folders can declare the same name (a renamed copy plus a seeded one).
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
      entries.push(toEntry(skill, await originOf(skill.name, skill.path)))
    }
    return { entries, hidden, skipped, panel: normalizePanel(state.panel) }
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
    const origin = await originOf(name, mdPath)
    return { ...toEntry(skill, origin), content: parsed.body }
  }

  /* -------------------------------------------------------------- seed --- */

  /** True when anything (file, dir, dangling link) already sits at path. */
  async function occupied(path) {
    try {
      await stat(path)
      return true
    } catch {
      return false
    }
  }

  /** Recursive copy: every file and subdirectory, file contents byte for byte. */
  async function copyTree(from, to) {
    const entries = await readdir(from, { withFileTypes: true })
    await mkdir(to, { recursive: true })
    for (const entry of entries) {
      const source = join(from, entry.name)
      const target = join(to, entry.name)
      if (entry.isDirectory()) {
        await copyTree(source, target)
      } else if (entry.isSymbolicLink()) {
        const resolved = await stat(source)
        if (resolved.isDirectory()) await copyTree(source, target)
        else await copyFile(source, target)
      } else {
        await copyFile(source, target)
      }
    }
  }

  /**
   * sha256 over the whole template set: every file's relative path and bytes,
   * in sorted path order. Empty string when there is nothing to fingerprint.
   * It describes the package's templates, not what sits in the data dir, so a
   * shipped template change shows up even when nothing was copied this run.
   */
  async function templateFingerprint() {
    const files = []
    async function walk(dir, prefix) {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const rel = prefix.length > 0 ? prefix + '/' + entry.name : entry.name
        if (entry.isDirectory()) await walk(join(dir, entry.name), rel)
        else if (entry.isFile()) files.push(rel)
      }
    }
    await walk(templateDir, '')
    if (files.length === 0) return ''
    files.sort()
    const hash = createHash('sha256')
    for (const rel of files) {
      let bytes
      try {
        bytes = await readFile(join(templateDir, rel))
      } catch {
        continue
      }
      hash.update(rel + '\u0000')
      hash.update(bytes)
      hash.update('\u0000')
    }
    return hash.digest('hex')
  }

  /**
   * Copy the package templates into <dataDir>/skills. First run takes all of
   * them; every later run fills only what is missing. An existing directory is
   * never opened for writing, so a user's edit always survives.
   *
   * Each copy lands in a dot-prefixed staging directory and is renamed into
   * place, so an interrupted run can never leave a half-written skill that the
   * next run would then treat as "already there".
   *
   * Returns { ok, seeded, skipped, failed }: names seeded this run, names left
   * alone because they already exist, and { name, reason } for what could not
   * be copied. ok is false only when something failed.
   */
  async function seed(seedOptions = {}) {
    void seedOptions
    const result = { ok: false, seeded: [], skipped: [], failed: [] }
    let entries
    try {
      entries = await readdir(templateDir, { withFileTypes: true })
    } catch (error) {
      const reason = '模板目录读不到 (' + String((error && error.message) || error) + ')'
      warn('seed: ' + reason + ' ' + templateDir)
      result.failed.push({ name: '', reason })
      return result
    }
    try {
      await mkdir(skillsDir, { recursive: true })
    } catch (error) {
      const reason = '技能目录建不出来 (' + String((error && error.message) || error) + ')'
      warn('seed: ' + reason + ' ' + skillsDir)
      result.failed.push({ name: '', reason })
      return result
    }

    // A factory skill counts as present when some folder in the data dir already
    // declares that name in its SKILL.md: a renamed folder is still the same
    // skill, and copying the template again would list one name twice.
    const declaredNames = new Map()
    try {
      for (const dirEntry of await readdir(skillsDir, { withFileTypes: true })) {
        if (dirEntry.name.startsWith('.')) continue
        if (!(await isSkillDirectory(dirEntry))) continue
        const mdPath = await entryFileOf(dirEntry.name, join(skillsDir, dirEntry.name))
        if (!mdPath) continue
        try {
          const parsed = parseSkillDocument(await readFile(mdPath, 'utf8'))
          const declared = parsed && frontField(parsed.front, 'name')
          if (isValidSkillName(declared) && !declaredNames.has(declared)) {
            declaredNames.set(declared, dirEntry.name)
          }
        } catch {
          // 读不出来的目录不参与判重：它是坏技能，不是「已经有」的技能。
        }
      }
    } catch {
      declaredNames.clear()
    }

    for (const entry of entries) {
      const name = entry.name
      if (name.startsWith('.')) continue
      if (!(await isSkillDirectory(entry, templateDir))) continue
      const target = join(skillsDir, name)
      if (await occupied(target)) {
        result.skipped.push(name)
        continue
      }
      if (declaredNames.has(name)) {
        // 已经有一份改了目录名的同名技能：补第二份就会在面板上出现两行。
        warn('seed: ' + name + ' 已由目录「' + declaredNames.get(name) + '」提供，跳过复制')
        result.skipped.push(name)
        continue
      }
      // Never land something the scanner would refuse anyway: an unparsable or
      // misnamed template would only sit in the data dir unlistable.
      const check = await readSkillDir(name, templateDir, true)
      if (!check || !check.ok) {
        result.failed.push({ name, reason: (check && check.reason) || '模板不合规' })
        continue
      }
      const staging = join(skillsDir, '.' + name + '.' + Math.random().toString(36).slice(2, 8) + '.seed')
      try {
        await copyTree(join(templateDir, name), staging)
        await rename(staging, target)
        result.seeded.push(name)
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {})
        const reason = String((error && error.message) || error)
        warn('seed: 复制 ' + name + ' 失败 ' + reason)
        result.failed.push({ name, reason })
      }
    }

    result.ok = result.failed.length === 0

    // Record what the package shipped: the seeded names (list() turns them into
    // source: 'bundled') plus a fingerprint of the template set itself. Written
    // only when something actually changed, so a quiet restart leaves the file
    // alone. 'hidden' and any other field the user's state grew are preserved.
    const fingerprint = await templateFingerprint()
    const state = await readState()
    const previous = stringList(state.seeded)
    const merged = previous.slice()
    for (const name of result.seeded) {
      if (!merged.includes(name)) merged.push(name)
    }
    merged.sort()
    const seededChanged = merged.length !== previous.length || merged.some((name, index) => name !== previous[index])
    const stampChanged = state.seedFingerprint !== fingerprint || state.seedVersion !== SEED_VERSION
    if (fingerprint.length > 0 && (seededChanged || stampChanged)) {
      try {
        await writeState({ ...state, seeded: merged, seedVersion: SEED_VERSION, seedFingerprint: fingerprint })
      } catch (error) {
        const reason = 'state.json 写不进去 (' + String((error && error.message) || error) + ')'
        warn('seed: ' + reason)
        result.failed.push({ name: SKILLS_DIR, reason })
        result.ok = false
      }
    }

    return result
  }

  /* ------------------------------------------------------------- arrive --- */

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
   * The one seed this deck performs in this process, for anyone who has to wait
   * for it. The host calls it at startup; GET /list awaits it before reading, so
   * the very first request can never read a list the seed has not filled
   * yet, and every call after the first gets the same promise instead of a
   * second pass over the templates. It never rejects: a broken template set
   * resolves with its own failed receipt, because the thing waiting on it is a
   * list request and a list must not be held hostage by the seed.
   */
  let seedRun = null
  function ready() {
    if (seedRun) return seedRun
    seedRun = Promise.resolve()
      .then(() => seed())
      .catch((error) => {
        const reason = messageOf(error)
        warn('seed: ' + reason)
        return { ok: false, seeded: [], skipped: [], failed: [{ name: '', reason }] }
      })
    return seedRun
  }

  return { list, overview, get, seed, ready, has, setHidden, hidden, panel, savePanel, dataDir, skillsDir, statePath, templateDir }
}

/** The DSH skills-service provider this deck answers with. */
export function createProvider(deck) {
  return {
    name: PROVIDER_NAME,
    list: (listOptions) => deck.list(listOptions),
    get: (candidate, getOptions) => deck.get(candidate, getOptions),
  }
}
