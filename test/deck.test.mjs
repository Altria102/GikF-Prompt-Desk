import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_SKILL_BYTES, createDeck, messageOf } from '../deck.js'

/** A throwaway data root: <tmp>/altria-prompt-deck-* holds skills/ and state.json. */
async function makeRoot() {
  return mkdtemp(join(tmpdir(), 'altria-prompt-deck-'))
}

/** Messages the deck wrote through the injected logger. */
function makeLogger() {
  const lines = []
  return { lines, warn: (line) => lines.push(String(line)) }
}

/** Write <root>/skills/<dirName>/SKILL.md. */
async function putSkill(root, dirName, frontmatter, body = '# 正文\n') {
  const dir = join(root, 'skills', dirName)
  await mkdir(dir, { recursive: true })
  const fence = '---\n' + frontmatter + '\n---\n'
  await writeFile(join(dir, 'SKILL.md'), fence + body, 'utf8')
  return dir
}

test('数据目录不存在时列表为空且不抛错', async () => {
  const root = await makeRoot()
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })
  assert.deepEqual(await deck.list(), [])
})

test('skills/ 目录为空时列表为空', async () => {
  const root = await makeRoot()
  await mkdir(join(root, 'skills'), { recursive: true })
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })
  assert.deepEqual(await deck.list(), [])
})

test('合规技能出现在列表里，字段齐全', async () => {
  const root = await makeRoot()
  const dir = await putSkill(root, 'krea2-portrait-prompt', 'name: krea2-portrait-prompt\ndescription: Krea 2 人像提示词\norder: 2')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const [entry, ...rest] = await deck.list()
  assert.equal(rest.length, 0)
  assert.equal(entry.name, 'krea2-portrait-prompt')
  assert.equal(entry.description, 'Krea 2 人像提示词')
  assert.deepEqual(entry.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(entry.source, 'custom')
  assert.equal(entry.origin, 'custom')
  assert.equal(entry.provider, 'altria-prompt-deck')
  assert.equal(entry.rank, 350)
  assert.equal(entry.path, join(dir, 'SKILL.md'))
  assert.equal(entry.locator.path, join(dir, 'SKILL.md'))
  assert.equal(entry.locator.directory, dir)
  assert.deepEqual(entry.resourceBase, { kind: 'directory', path: dir })
})

test('get 取回技能正文', async () => {
  const root = await makeRoot()
  await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS 提示词', '# 正文\n这一行是正文。\n')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const skill = await deck.get('mohe-moss')
  assert.ok(skill)
  assert.equal(skill.name, 'mohe-moss')
  assert.match(skill.content, /这一行是正文。/)
  assert.equal(skill.description, 'MOSS 提示词')
})

test('get 传入不存在的技能返回 undefined', async () => {
  const root = await makeRoot()
  await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS 提示词')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  assert.equal(await deck.get('no-such-skill'), undefined)
})

test('get 时 SKILL.md 已被删除返回 undefined', async () => {
  const root = await makeRoot()
  const dir = await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS 提示词')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const [entry] = await deck.list()
  await rm(join(dir, 'SKILL.md'))
  assert.equal(await deck.get(entry), undefined)
})

test('缺 SKILL.md 的子目录被跳过并留一行 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await mkdir(join(root, 'skills', 'empty-skill'), { recursive: true })
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  assert.deepEqual(await deck.list(), [])
  assert.equal(logger.lines.length, 1)
  assert.match(logger.lines[0], /empty-skill/)
})

test('frontmatter name 与目录名不一致：按 frontmatter 的 name 列出，并留一行 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await putSkill(root, 'krea2-portrait-prompt', 'name: qwen-image-prompt\ndescription: 名字对不上')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  // 从别处拖进来的文件夹常以自己的名字命名，不该因此消失。
  const listed = await deck.list()
  assert.deepEqual(listed.map((skill) => skill.name), ['qwen-image-prompt'])
  assert.equal(listed[0].locator.directory.endsWith('krea2-portrait-prompt'), true)
  assert.equal(logger.lines.length, 1)
  assert.match(logger.lines[0], /name/)
})

test('目录名不合规的目录被跳过并留一行 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await putSkill(root, 'bad_name', 'name: bad_name\ndescription: 下划线不合规')
  await putSkill(root, '带 空格', 'name: 带 空格\ndescription: 空格不合规')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  assert.deepEqual(await deck.list(), [])
  assert.equal(logger.lines.length, 2)
})

test('以点开头的目录被忽略，且不留 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await putSkill(root, '.cache', 'name: .cache\ndescription: 隐藏目录')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  assert.deepEqual(await deck.list(), [])
  assert.deepEqual(logger.lines, [])
})

test('SKILL.md 超过大小上限的目录被跳过并留一行 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  const filler = 'x'.repeat(MAX_SKILL_BYTES + 64)
  await putSkill(root, 'huge-skill', 'name: huge-skill\ndescription: 太大\nnote: ' + filler)
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  assert.deepEqual(await deck.list(), [])
  assert.equal(logger.lines.length, 1)
  assert.match(logger.lines[0], /huge-skill/)
})

test('只扫直接子目录，不递归', async () => {
  const root = await makeRoot()
  await putSkill(root, 'top-level', 'name: top-level\ndescription: 直接子目录')
  await putSkill(root, join('outer', 'nested'), 'name: nested\ndescription: 二级目录')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const names = (await deck.list()).map((skill) => skill.name)
  assert.deepEqual(names, ['top-level'])
})

test('order 缺失排到末尾，同 order 按名字升序', async () => {
  const root = await makeRoot()
  await putSkill(root, 'no-order', 'name: no-order\ndescription: 没有 order')
  await putSkill(root, 'late', 'name: late\ndescription: order 20\norder: 20')
  await putSkill(root, 'second-b', 'name: second-b\ndescription: order 5\norder: 5')
  await putSkill(root, 'second-a', 'name: second-a\ndescription: order 5\norder: 5')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const names = (await deck.list()).map((skill) => skill.name)
  assert.deepEqual(names, ['second-a', 'second-b', 'late', 'no-order'])
})

test('setHidden 后列表少一项，技能文件仍在磁盘上', async () => {
  const root = await makeRoot()
  await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS 提示词')
  await putSkill(root, 'qwen-image-prompt', 'name: qwen-image-prompt\ndescription: Qwen 提示词')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  await deck.setHidden('mohe-moss', true)
  const names = (await deck.list()).map((skill) => skill.name)
  assert.deepEqual(names, ['qwen-image-prompt'])
  assert.match(await readFile(join(root, 'skills', 'mohe-moss', 'SKILL.md'), 'utf8'), /MOSS 提示词/)
})

test('取消隐藏后技能回到列表', async () => {
  const root = await makeRoot()
  await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS 提示词')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  await deck.setHidden('mohe-moss', true)
  await deck.setHidden('mohe-moss', false)
  assert.deepEqual((await deck.list()).map((skill) => skill.name), ['mohe-moss'])
})

test('隐藏名单跨实例持久化，被隐藏的技能取不到正文', async () => {
  const root = await makeRoot()
  await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS 提示词')
  const first = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })
  await first.setHidden('mohe-moss', true)

  const second = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })
  assert.deepEqual(await second.hidden(), ['mohe-moss'])
  assert.equal(await second.get('mohe-moss'), undefined)
})


/* ---------------------------------------- order 严格解析 / 缺 description --- */

/** 在 <root>/templates/<dirName>/ 写一个出厂模板，供 ready()/来源判定用。 */
async function putTemplateSkill(root, dirName, frontmatter, body = '# 模板正文\n') {
  const dir = join(root, 'templates', dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\n' + frontmatter + '\n---\n' + body, 'utf8')
  return dir
}

test('order 只认整串整数：3abc、7.5 这类退回 999', async () => {
  const root = await makeRoot()
  await putSkill(root, 'real-order', 'name: real-order\ndescription: 正常\norder: 1')
  await putSkill(root, 'padded-order', 'name: padded-order\ndescription: 前后空白\norder: " 4 "')
  await putSkill(root, 'junk-order', 'name: junk-order\ndescription: 尾巴带字\norder: 3abc')
  await putSkill(root, 'float-order', 'name: float-order\ndescription: 小数\norder: 7.5')
  await putSkill(root, 'empty-order', 'name: empty-order\ndescription: 空值\norder:')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const orders = Object.fromEntries((await deck.list()).map((skill) => [skill.name, skill.order]))
  assert.equal(orders['real-order'], 1)
  assert.equal(orders['padded-order'], 4)
  assert.equal(orders['junk-order'], 999)
  assert.equal(orders['float-order'], 999)
  assert.equal(orders['empty-order'], 999)
})

test('缺 description 照样列出：description 是空串，并留一行 warn', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await putSkill(root, 'no-desc', 'name: no-desc')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  const entries = await deck.list()
  assert.deepEqual(entries.map((entry) => entry.name), ['no-desc'])
  assert.equal(entries[0].description, '')
  const warned = logger.lines.filter((line) => line.includes('no-desc') && line.includes('description'))
  assert.equal(warned.length, 1, '缺 description 只该留一行 warn，实际：' + JSON.stringify(logger.lines))
})

test('list 与 get 对同一个技能给出同一套条目字段，只差正文', async () => {
  const root = await makeRoot()
  await putSkill(root, 'with-desc', 'name: with-desc\ndescription: 有描述\norder: 3\nwhenToUse: 写海报时')
  await putSkill(root, 'no-desc', 'name: no-desc\norder: 4')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const listed = await deck.list()
  assert.deepEqual(listed.map((entry) => entry.name), ['with-desc', 'no-desc'])
  for (const entry of listed) {
    const fetched = await deck.get(entry.name)
    assert.ok(fetched, entry.name)
    const { content, ...rest } = fetched
    assert.equal(typeof content, 'string')
    assert.deepEqual(rest, entry, entry.name)
  }
})

/* ------------------------------------------------ 播种 promise / 目录存在 --- */

test('ready() 本次进程内只播种一次，两次调用拿到同一个 promise', async () => {
  const root = await makeRoot()
  await putTemplateSkill(root, 'alpha', 'name: alpha\ndescription: 出厂 A')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'templates'), logger: makeLogger() })

  assert.equal(typeof deck.ready, 'function', 'deck 得暴露 ready()')
  const first = deck.ready()
  const second = deck.ready()
  assert.equal(first, second, '第二次调用必须拿到同一个 promise')

  const result = await first
  assert.equal(result.ok, true)
  assert.deepEqual(result.seeded, ['alpha'])
  assert.deepEqual((await deck.list()).map((skill) => skill.name), ['alpha'])
})

test('播种失败也 resolve：ready() 把失败收成 failed，不打断等它的列表', async () => {
  const root = await makeRoot()
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  const result = await deck.ready()
  assert.equal(result.ok, false)
  assert.ok(Array.isArray(result.failed) && result.failed.length > 0)
  assert.deepEqual(await deck.list(), [])
})

test('has() 答的是「这个技能目录里有没有 SKILL.md」', async () => {
  const root = await makeRoot()
  const dir = await putSkill(root, 'mohe-moss', 'name: mohe-moss\ndescription: MOSS')
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger: makeLogger() })

  assert.equal(typeof deck.has, 'function', 'deck 得暴露 has()')
  assert.equal(await deck.has('mohe-moss'), true)
  assert.equal(await deck.has('no-such-skill'), false)
  assert.equal(await deck.has('../etc/passwd'), false)

  await rm(join(dir, 'SKILL.md'))
  assert.equal(await deck.has('mohe-moss'), false)
})

test('messageOf 只有一份，住在 deck.js 里', async () => {
  const root = new URL('..', import.meta.url)
  const files = ['deck.js', 'routes.js', 'index.js']
  const sources = await Promise.all(files.map((file) => readFile(new URL(file, root), 'utf8')))
  const defining = files.filter((file, index) => /function\s+messageOf\s*\(/.test(sources[index]))
  assert.deepEqual(defining, ['deck.js'])
  assert.equal(messageOf(new Error('炸了')), '炸了')
  assert.equal(messageOf(undefined), '未知错误')
})

test('文件夹里只有一个以自己命名的 .md（没有 SKILL.md）也能列出来', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  const dir = join(root, 'skills', '角色设定卡Skill-5.4')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, '角色设定卡Skill-5.4.md'),
    '---\nname: character-design-sheet\ndescription: 角色设定板\n---\n\n正文\n',
    'utf8',
  )
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  // 从别处导入的文件夹常有自己的文件名与带点的目录名，都该认。
  const listed = await deck.list()
  assert.deepEqual(listed.map((skill) => skill.name), ['character-design-sheet'])
})

test('跳过时把原因带出来：没有可用入口目录不会静默消失', async () => {
  const root = await makeRoot()
  const logger = makeLogger()
  await putSkill(root, 'good-one', 'name: good-one\ndescription: 正常')
  await mkdir(join(root, 'skills', 'empty-dir'), { recursive: true })
  const deck = createDeck({ dataDir: root, templateDir: join(root, 'nowhere'), logger })

  const seen = await deck.overview()
  assert.deepEqual(seen.entries.map((entry) => entry.name), ['good-one'])
  assert.equal(seen.skipped.length, 1)
  assert.equal(seen.skipped[0].dir, 'empty-dir')
  assert.match(seen.skipped[0].reason, /SKILL\.md|\.md/)
})
