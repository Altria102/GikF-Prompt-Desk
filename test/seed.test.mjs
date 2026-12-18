import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeck } from '../deck.js'

/** 三个出厂模板的名字，与 deck/skills/ 下的目录同名。 */
const TEMPLATES = ['krea2-portrait-prompt', 'qwen-image-prompt', 'mohe-moss']

/** 一次性数据根目录：<tmp>/altria-prompt-deck-seed-* 下有 skills/、templates/ 与 state.json。 */
async function makeRoot() {
  return mkdtemp(join(tmpdir(), 'altria-prompt-deck-seed-'))
}

/** deck 通过注入的 logger 写出的 warn 行。 */
function makeLogger() {
  const lines = []
  return { lines, warn: (line) => lines.push(String(line)) }
}

/** 在 <root>/templates/<dirName>/ 写一个技能目录；files 是相对路径到内容。 */
async function putTemplate(root, dirName, frontmatter, body = '# 模板正文\n') {
  const dir = join(root, 'templates', dirName)
  await mkdir(dir, { recursive: true })
  const fence = '---\n' + frontmatter + '\n---\n'
  await writeFile(join(dir, 'SKILL.md'), fence + body, 'utf8')
  return dir
}

/** 在模板目录里补一个附带文件（模板技能可以不是单文件）。 */
async function putTemplateFile(root, dirName, relPath, content) {
  const file = join(root, 'templates', dirName, relPath)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, content, 'utf8')
  return file
}

/** 一份最小的三模板模板库，正文各不相同，方便断言「复制的是哪一家的内容」。 */
async function putAllTemplates(root) {
  for (const name of TEMPLATES) {
    await putTemplate(root, name, 'name: ' + name + '\ndescription: ' + name + ' 的说明', '# 正文\n模板 ' + name + ' 的原始正文\n')
  }
}

/** 直接在数据目录里放一个技能，模拟用户自己建的——不是播种来的。 */
async function putDataSkill(root, dirName, frontmatter, body = '# 自建正文\n') {
  const dir = join(root, 'skills', dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\n' + frontmatter + '\n---\n' + body, 'utf8')
  return dir
}

function deckFor(root, logger = makeLogger()) {
  return createDeck({ dataDir: root, templateDir: join(root, 'templates'), logger })
}

test('首跑：空数据目录里三个模板全部到位', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  const deck = deckFor(root)

  const result = await deck.seed()

  assert.equal(result.ok, true)
  assert.deepEqual(result.seeded.slice().sort(), TEMPLATES.slice().sort())
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.failed, [])
  for (const name of TEMPLATES) {
    const copied = await readFile(join(root, 'skills', name, 'SKILL.md'), 'utf8')
    const original = await readFile(join(root, 'templates', name, 'SKILL.md'), 'utf8')
    assert.equal(copied, original)
  }
})

test('再次播种不重复复制，已存在的目录一个字节都不碰', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  const first = deckFor(root)
  await first.seed()

  const touched = join(root, 'skills', 'mohe-moss', 'SKILL.md')
  await writeFile(touched, '---\nname: mohe-moss\ndescription: 我改过\n---\n\n# 我改过的正文\n', 'utf8')
  const before = await readFile(touched)

  const second = deckFor(root)
  const result = await second.seed()

  assert.equal(result.ok, true)
  assert.deepEqual(result.seeded, [])
  assert.deepEqual(result.skipped.slice().sort(), TEMPLATES.slice().sort())
  assert.deepEqual(result.failed, [])
  assert.deepEqual(await readFile(touched), before)
  assert.deepEqual((await readdir(join(root, 'skills'))).slice().sort(), TEMPLATES.slice().sort())
})

test('用户改过的正文在重启后的播种里原样保留', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  const marker = '这一行是用户自己写的，播种不许覆盖。'
  await writeFile(
    join(root, 'skills', 'krea2-portrait-prompt', 'SKILL.md'),
    '---\nname: krea2-portrait-prompt\ndescription: 改过\n---\n\n' + marker + '\n',
    'utf8',
  )

  const restarted = deckFor(root)
  const result = await restarted.seed()

  assert.deepEqual(result.seeded, [])
  const after = await readFile(join(root, 'skills', 'krea2-portrait-prompt', 'SKILL.md'), 'utf8')
  assert.match(after, new RegExp(marker))
  assert.doesNotMatch(after, /模板 krea2-portrait-prompt 的原始正文/)
})

test('数据目录被整个删掉后播种等价首跑', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  await rm(join(root, 'skills'), { recursive: true, force: true })
  await rm(join(root, 'state.json'), { force: true })

  const result = await deckFor(root).seed()

  assert.equal(result.ok, true)
  assert.deepEqual(result.seeded.slice().sort(), TEMPLATES.slice().sort())
  for (const name of TEMPLATES) {
    assert.match(await readFile(join(root, 'skills', name, 'SKILL.md'), 'utf8'), new RegExp('模板 ' + name + ' 的原始正文'))
  }
})

test('播种后模板名进 state.json，list 把出厂模板标成 bundled、自建的标成 custom', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()
  await putDataSkill(root, 'my-own-skill', 'name: my-own-skill\ndescription: 我自己放的')

  const state = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
  assert.deepEqual(state.seeded.slice().sort(), TEMPLATES.slice().sort())

  const entries = await deckFor(root).list()
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  for (const name of TEMPLATES) {
    assert.equal(byName.get(name).source, 'bundled', name)
    assert.equal(byName.get(name).origin, 'bundled', name)
  }
  assert.equal(byName.get('my-own-skill').source, 'custom')
  assert.equal(byName.get('my-own-skill').origin, 'custom')
})

test('改过目录名的出厂技能：再次播种不补第二份，面板仍是一行', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  // 用户把文件夹改名，frontmatter 的 name 一字没动。
  await rename(join(root, 'skills', 'mohe-moss'), join(root, 'skills', 'mohe-moss-改名'))
  const again = await deckFor(root).seed()

  assert.deepEqual(again.seeded, [], '改名不是「缺了这个技能」，不该再复制一份')
  assert.ok(again.skipped.includes('mohe-moss'), '跳过的名单里要有它')
  const dirs = (await readdir(join(root, 'skills'))).filter((name) => !name.startsWith('.'))
  assert.deepEqual(
    dirs.sort(),
    [...TEMPLATES.filter((name) => name !== 'mohe-moss'), 'mohe-moss-改名'].sort(),
    '不该多出第二个 mohe-moss 目录',
  )
  const rows = (await deckFor(root).list()).filter((entry) => entry.name === 'mohe-moss')
  assert.equal(rows.length, 1, '同名只列一行')
  assert.equal(rows[0].origin, 'bundled', '内容没动，仍是出厂')
})

test('两个目录声明同一个 name：列表只出一行，并留一行 warn 说明跳过了谁', async () => {
  const root = await makeRoot()
  await mkdir(join(root, 'skills', 'dup-a'), { recursive: true })
  await mkdir(join(root, 'skills', 'dup-b'), { recursive: true })
  await writeFile(join(root, 'skills', 'dup-a', 'SKILL.md'), '---\nname: same-skill\ndescription: A\n---\n', 'utf8')
  await writeFile(join(root, 'skills', 'dup-b', 'SKILL.md'), '---\nname: same-skill\ndescription: B\n---\n', 'utf8')

  const logger = makeLogger()
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })
  const entries = await deck.list()

  assert.equal(entries.length, 1, '一个 name 只占一行')
  assert.equal(entries[0].name, 'same-skill')
  assert.ok(logger.lines.some((line) => /同名/.test(line)), '要有一行 warn 说明有目录被跳过')
})

test('同一套模板指纹稳定，模板正文变了指纹跟着变', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  const first = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
  assert.equal(typeof first.seedFingerprint, 'string')
  assert.match(first.seedFingerprint, /^[0-9a-f]{16,}$/)

  await deckFor(root).seed()
  const second = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
  assert.equal(second.seedFingerprint, first.seedFingerprint)

  await writeFile(
    join(root, 'templates', 'mohe-moss', 'SKILL.md'),
    '---\nname: mohe-moss\ndescription: 新版模板\n---\n\n# 新版正文\n',
    'utf8',
  )
  await deckFor(root).seed()
  const third = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
  assert.notEqual(third.seedFingerprint, first.seedFingerprint)
  assert.deepEqual(third.seeded.slice().sort(), TEMPLATES.slice().sort())
})

test('播种不抹掉隐藏名单，两个字段并存', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  const deck = deckFor(root)
  await deck.seed()
  await deck.setHidden('mohe-moss', true)

  await deckFor(root).seed()

  const state = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
  assert.deepEqual(state.hidden, ['mohe-moss'])
  assert.deepEqual(state.seeded.slice().sort(), TEMPLATES.slice().sort())
})

test('模板目录不存在时返回 ok:false、failed 有记录，不抛错', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  const result = await deck.seed()

  assert.equal(result.ok, false)
  assert.deepEqual(result.seeded, [])
  assert.deepEqual(result.skipped, [])
  assert.equal(result.failed.length, 1)
  assert.equal(typeof result.failed[0].reason, 'string')
  assert.ok(result.failed[0].reason.length > 0)
  assert.equal(logger.lines.length, 1)
})

test('不合规的模板不复制、计入 failed、留一行 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await putAllTemplates(root)
  // 缺 SKILL.md
  await mkdir(join(root, 'templates', 'broken-empty'), { recursive: true })
  // frontmatter 名字与目录名对不上
  await putTemplate(root, 'broken-name', 'name: another-name\ndescription: 名字对不上')
  // 没有 frontmatter
  await mkdir(join(root, 'templates', 'broken-front'), { recursive: true })
  await writeFile(join(root, 'templates', 'broken-front', 'SKILL.md'), '# 只有正文，没有 frontmatter\n', 'utf8')

  const result = await deckFor(root, logger).seed()

  assert.equal(result.ok, false)
  assert.deepEqual(result.seeded.slice().sort(), TEMPLATES.slice().sort())
  assert.deepEqual(result.failed.map((item) => item.name).sort(), ['broken-empty', 'broken-front', 'broken-name'])
  for (const name of ['broken-empty', 'broken-front', 'broken-name']) {
    assert.deepEqual(await readdir(join(root, 'skills')).then((names) => names.includes(name)), false, name)
  }
  assert.ok(logger.lines.length >= 3)
  assert.deepEqual((await readdir(join(root, 'skills'))).slice().sort(), TEMPLATES.slice().sort())
})

test('模板的整棵目录树都复制，子目录和附带文件逐字节一致', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await putTemplateFile(root, 'qwen-image-prompt', 'refs/文生图.md', '# 附带文件\n内容 A\n')
  await putTemplateFile(root, 'qwen-image-prompt', 'refs/nested/deep.txt', 'deep\n')

  const result = await deckFor(root).seed()

  assert.deepEqual(result.seeded.slice().sort(), TEMPLATES.slice().sort())
  const copied = join(root, 'skills', 'qwen-image-prompt')
  assert.equal(await readFile(join(copied, 'refs', '文生图.md'), 'utf8'), '# 附带文件\n内容 A\n')
  assert.equal(await readFile(join(copied, 'refs', 'nested', 'deep.txt'), 'utf8'), 'deep\n')
})

test('同名目录已存在但没有 SKILL.md 也只跳过，不补写', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await mkdir(join(root, 'skills', 'mohe-moss'), { recursive: true })

  const result = await deckFor(root).seed()

  assert.deepEqual(result.skipped.slice().sort(), ['mohe-moss'])
  assert.deepEqual(await readdir(join(root, 'skills', 'mohe-moss')), [])
})

test('出厂真模板：默认 templateDir 播种后三个技能全部可列，来源标 bundled', async () => {
  const root = await makeRoot()
  const deck = createDeck({ dataDir: root, logger: makeLogger() })

  const result = await deck.seed()

  assert.equal(result.ok, true)
  assert.deepEqual(result.seeded.slice().sort(), TEMPLATES.slice().sort())
  const entries = await deck.list()
  assert.deepEqual(entries.map((entry) => entry.name).sort(), TEMPLATES.slice().sort())
  for (const entry of entries) {
    assert.equal(entry.source, 'bundled', entry.name)
    assert.equal(entry.origin, 'bundled', entry.name)
    await readFile(entry.path, 'utf8')
  }
  for (const name of TEMPLATES) {
    const shipped = await readFile(join(deck.templateDir, name, 'SKILL.md'), 'utf8')
    const seeded = await readFile(join(root, 'skills', name, 'SKILL.md'), 'utf8')
    assert.equal(seeded, shipped)
  }
})

test('播种不在数据目录里留下暂存目录', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  const names = await readdir(join(root, 'skills'))
  assert.deepEqual(names.slice().sort(), TEMPLATES.slice().sort())
})

test('模板是符号链接（Windows 上是 junction）目录时照样播种', async (t) => {
  const root = await makeRoot()
  await putAllTemplates(root)
  const outside = join(root, 'outside-skill')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'SKILL.md'), '---\nname: linked-skill\ndescription: 链接模板\n---\n\n# 链接正文\n', 'utf8')
  const link = join(root, 'templates', 'linked-skill')
  try {
    await symlink(outside, link, 'junction')
  } catch (error) {
    t.diagnostic('当前环境建不了目录链接，跳过：' + String((error && error.code) || error))
    return
  }

  const result = await deckFor(root).seed()

  assert.deepEqual(result.seeded.slice().sort(), [...TEMPLATES, 'linked-skill'].sort())
  assert.match(await readFile(join(root, 'skills', 'linked-skill', 'SKILL.md'), 'utf8'), /链接正文/)
})


/* --------------------------------------- 来源判定：按内容，不按 state.json --- */

test('来源按内容判：state.json 丢掉后出厂技能仍然是 bundled', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()
  // 状态文件被整个删掉：旧的 seeded 名单没了，内容还是模板那一份。
  await rm(join(root, 'state.json'), { force: true })

  const entries = await deckFor(root).list()
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  for (const name of TEMPLATES) {
    assert.equal(byName.get(name).source, 'bundled', name)
    assert.equal(byName.get(name).origin, 'bundled', name)
  }
})

test('删掉出厂技能后自建同名目录：内容不同算「出厂·已改」，同名本身不是来源证据', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  await rm(join(root, 'skills', 'mohe-moss'), { recursive: true, force: true })
  await putDataSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: 我自己写的同名技能', '# 我自己写的正文\n')
  // 再播种一次：目录已存在，只跳过，state.json 里可能还记着这个名字。
  await deckFor(root).seed()

  const entry = (await deckFor(root).list()).find((skill) => skill.name === 'mohe-moss')
  assert.ok(entry)
  // 判据只看内容（规则 a）：同名目录里的 SKILL.md 与模板不同，就落在「已改」。
  // 「改过出厂技能」与「删掉后自建同名」在这里不可区分 —— 三态的已知边界，
  // 写法如此，不当漏判修。
  assert.equal(entry.source, 'bundled')
  assert.equal(entry.origin, 'edited')
  // get() 也得给同一个答案。
  const loaded = await deckFor(root).get('mohe-moss')
  assert.equal(loaded.source, 'bundled')
  assert.equal(loaded.origin, 'edited')
})

test('删掉出厂技能后自建同名、SKILL.md 抄得一字不差：仍判 bundled，本地无从分辨', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  const mdPath = join(root, 'skills', 'mohe-moss', 'SKILL.md')
  const shipped = await readFile(mdPath)
  await rm(join(root, 'skills', 'mohe-moss'), { recursive: true, force: true })
  await mkdir(join(root, 'skills', 'mohe-moss'), { recursive: true })
  await writeFile(mdPath, shipped)

  const entry = (await deckFor(root).list()).find((skill) => skill.name === 'mohe-moss')
  assert.equal(entry.source, 'bundled')
  assert.equal(entry.origin, 'bundled')
})

test('改过正文的出厂技能标 edited，source 仍是 bundled', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  await writeFile(
    join(root, 'skills', 'krea2-portrait-prompt', 'SKILL.md'),
    '---\nname: krea2-portrait-prompt\ndescription: 我改过\n---\n\n# 我改过的正文\n',
    'utf8',
  )

  const entry = (await deckFor(root).list()).find((skill) => skill.name === 'krea2-portrait-prompt')
  // 三态：还是出厂带来的，只是内容被改过——source 不为它改含义。
  assert.equal(entry.source, 'bundled')
  assert.equal(entry.origin, 'edited')
  // get() 与 list() 必须同一答案。
  const loaded = await deckFor(root).get('krea2-portrait-prompt')
  assert.equal(loaded.source, 'bundled')
  assert.equal(loaded.origin, 'edited')
})

test('只改 SKILL.md 之外的文件不算改：references 动了仍是 bundled', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()

  // 规则 (a)：判据只看 SKILL.md，改其余文件不改变来源。
  const references = join(root, 'skills', 'krea2-portrait-prompt', 'references')
  await mkdir(references, { recursive: true })
  await writeFile(join(references, 'notes.md'), '# 我自己加的笔记\n', 'utf8')

  const entry = (await deckFor(root).list()).find((skill) => skill.name === 'krea2-portrait-prompt')
  assert.equal(entry.source, 'bundled')
  assert.equal(entry.origin, 'bundled')
})

test('模板目录不存在时所有技能标 custom，不抛错', async () => {
  const root = await makeRoot()
  await putDataSkill(root, 'my-own-skill', 'name: my-own-skill\ndescription: 我自己放的')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const entries = await deck.list()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].source, 'custom')
  assert.equal(entries[0].origin, 'custom')
  const loaded = await deck.get('my-own-skill')
  assert.equal(loaded.source, 'custom')
  assert.equal(loaded.origin, 'custom')
})

test('模板里没有这个名字时标 custom，即便 state.json 记着同名', async () => {
  const root = await makeRoot()
  await putAllTemplates(root)
  await deckFor(root).seed()
  await putDataSkill(root, 'my-own-skill', 'name: my-own-skill\ndescription: 自建')

  // 手工把自建名字写进 seeded，模拟旧状态残留：来源仍按内容判。
  const statePath = join(root, 'state.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  state.seeded = [...state.seeded, 'my-own-skill']
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')

  const entry = (await deckFor(root).list()).find((skill) => skill.name === 'my-own-skill')
  assert.equal(entry.source, 'custom')
  assert.equal(entry.origin, 'custom')
})
