import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeck } from '../deck.js'

test('纯目录模型：空数据目录返回空列表，不播种任何东西', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deck-noseed-'))
  try {
    const deck = await createDeck({ dataDir: root })
    await deck.ready()
    const skills = await deck.list()
    assert.deepEqual(skills, [], '没放文件就没技能——启动时不许从 templateDir 播种')
    assert.equal(deck.templateDir, undefined, 'templateDir 概念已删除')
    assert.equal(deck.seed, undefined, 'seed 已删除')
    assert.equal(typeof deck.ready, 'function', 'ready 等待语义保留')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('纯目录模型：手动放一个技能目录即被列出（AI 导入路径）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deck-noseed-'))
  try {
    const deck = await createDeck({ dataDir: root })
    await deck.ready()
    const dir = join(root, 'skills', 'hand-made-skill')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: hand-made-skill\ndescription: 手放的技能\n---\n\n正文')
    const skills = await deck.list()
    assert.equal(skills.length, 1)
    assert.equal(skills[0].name, 'hand-made-skill')
    assert.equal(skills[0].description, '手放的技能')
  } finally { await rm(root, { recursive: true, force: true }) }
})