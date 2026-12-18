# GikF-Prompt-Desk 重构规格（Spec）

## Problem Statement

技能台插件现有功能面与实际使用脱节：

1. **出厂种子机制是负担不是功能**：seed/restore/出厂徽章/模板目录横跨 4 个文件 160+ 处引用，但 30 个技能全部是用户自己放进数据目录的，出厂模板只贡献 3 个且早已被改过。三态徽章（出厂/出厂·已改/自定义）每天看见却没有一次帮上忙。
2. **手动导入机制与 AI 工作流脱节**：技能导入实际由 AI 执行（写 SKILL.md 进数据目录），面板里的「重新扫描」「恢复出厂」反而成了多余操作。
3. **信息架构弱**：13 个分组堆叠展示找技能靠肉眼扫；没有搜索；description 质量无从知晓；哪些技能常用、哪些是摆设没有数据。

## Solution

**纯目录模型 + 墨刻 Inkwell 视觉重构**：

- 技能的唯一来源是数据目录（`<dataDir>/skills/<name>/SKILL.md`）。AI 或用户直接放文件即完成导入，删除文件即卸载。面板是这台目录的「浏览器 + 管理器」。
- 删除整套出厂种子机制：seed、restore、模板目录、出厂徽章、三态 origin、重新扫描按钮。启动时不再播种，数据目录里有什么就列什么。
- 视觉与布局按定稿设计稿（`design/panel.html`，墨刻 Inkwell 设计系统 + 夜读主题）：左侧分组导航 + 右侧搜索/排序列表 + 底部详情条。

## User Stories

1. 作为技能使用者，我想在左栏按分组筛选技能，右栏只显示该组，以便在 30 个技能里快速定位。
2. 作为技能使用者，我想用搜索框按名字/描述/备注即时过滤，以便不记得分组时也能找到技能。
3. 作为技能使用者，我想把排序切到「最近用」或「最常用」，以便常用的技能排前面。
4. 作为技能使用者，我想看到每个技能的使用次数与最近使用时间，以便知道哪些技能是摆设。
5. 作为技能使用者，我想在行内直接开关技能，以便临时屏蔽某类技能。
6. 作为技能使用者，我想点一行看到底部详情条（完整 description + 快捷操作），以便不弹遮罩就能看全信息。
7. 作为技能使用者，我想点「插入指令」把 /skill-name 填进输入框，以便快速调用。
8. 作为技能使用者，我想点「打开目录」在文件管理器里打开技能文件夹，以便直接管理文件。
9. 作为技能使用者，我想点「编辑 SKILL.md」在详情条里直接编辑并保存，以便改错别字不用切应用。
10. 作为技能使用者，我想点「复制技能」把现有技能复制成 `xxx-copy`，以便在成熟模板上改新技能。
11. 作为技能使用者，我想让 AI 优化某个技能（按钮触发，把 SKILL.md 丢进对话），以便不用自己手动复制内容。
12. 作为技能使用者，我想在行上看到黄点标记 description 过短，以便知道哪些技能需要补描述。
13. 作为技能使用者，我想在左栏底部「新分组」建分组、右键技能归组，以便维护自己的分类。
14. 作为技能使用者，我想让折叠/选中的分组状态被记住，以便下次打开面板保持上次的样子。
15. 作为技能使用者，我想让 AI 直接往数据目录放文件来完成导入，以便面板不需要任何导入按钮。
16. 作为技能使用者，我想让分组、备注、用量数据在数据目录的 state.json 里持久化，以便升级插件不丢配置。
17. 作为技能使用者，我想把常用技能组合（出词引擎+词库+反推）存成命名搭配，以便一次点击插入整套指令。
18. 作为技能使用者，我想让搭配成员自动带上 SKILL.md 里的角色说明，以便不用每个组合手写介绍。
19. 作为技能使用者，我想在搭配里就地覆盖某个成员的说明，以便同一技能在不同组合里标注不同角色。

## Implementation Decisions

- **删除清单**（出厂种子机制全套）：deck.js 的 seed/seedFingerprint/SEED_VERSION/templateDir/orIGIN_*/SOURCE_*；routes.js 的 RESTORE_PATH/buildRestorePayload/restoreHandler；client.js 的 postRestore/RestoreSummary/SourceBadge/恢复出厂卡片；index.js 的 templateDir 注入；`skills/` 工厂模板目录整个删除；seed.test.mjs 整个删除；deck 对象面缩为 `{ list, overview, get, has, setHidden, hidden, panel, savePanel, dataDir, skillsDir, statePath }`。
- **state.json 结构变更**：去掉 `seeded`/`seedVersion`/`seedFingerprint`；保留 `hidden`/`panel`（groups + skills map）；新增 `usage`（`{ [name]: { count, lastUsed } }`）。旧 state.json 里多余键读取时忽略，不迁移。
- **新增路由**：`POST /api/altria-prompt-deck/save-skill`（写回 SKILL.md，路径校验限数据目录内）；`POST /api/altria-prompt-deck/copy-skill`（复制技能文件夹为 `<name>-copy`，重名自动 `-copy-2`）。已有 open-dir 路由保留。
- **搭配（pairings）**：state.json 增 `pairings: [{ id, name, members: [{ name, note }] }]`。成员说明显示优先级：组合内 note > SKILL.md frontmatter `role` > description。frontmatter 新增可选 `role` 字段（AI 一次性为存量 30 技能补全）。插入整套按成员顺序逐条插入输入框，插入前逐个 /check 校验，失效成员跳过并提示。设计稿 design/pairing.html。
- **用量记录**：客户端每次成功插入指令后 `POST /api/altria-prompt-deck/usage`（body: name），宿主更新 state.json。列表读取时带上。
- **description 质量检查**：宿主 list 时对 description 长度 < 20 字的技能标 `descShort: true`，客户端画黄点。
- **UI 骨架**：按 design/panel.html 定稿——deck-nav（132px 分组导航，.toc 结构）+ deck-main（搜索/排序/刷新工具条 + 技能列表 + 底部详情条）。视觉全部走 Inkwell tokens.css/components.css + 夜读主题，组件类 .toc/.btn/.switch/.kbd/.num 直接对应。现有 DetailSheet 遮罩弹窗改为底部详情条；分组管理改为左栏底部入口 + 行内右键归组。
- **兼容不变项**：技能提供者注册（DSH skills.registerProvider）、/check 路由（插入前校验）、hidden 开关语义（关掉的技能不注册给 AI）、composer 插入桥、open-dir 路由。包名 `@local/altria-prompt-deck` 不变。

## Testing Decisions

- 好测试只测外部行为：路由请求/响应、deck API 对临时目录的读写、渲染出的文本与点击结果。
- 删除种子机制：改写 deck.test.mjs 与 routes.test.mjs 中 seed 相关断言（预计删 24 条），新增「数据目录有什么就列什么」的最小列表测试。
- 新路由：save-skill（成功写回/越界 403/非法名 400）、copy-skill（成功复制/重名后缀/越界 403）、usage（计数累加/未知技能 404）——沿用 routes.test.mjs 的桩宿主模式。
- 用量与排序：deck.test.mjs 里测 usage 累加与 lastUsed 更新；client.test.mjs 里测排序切换后行顺序变化。
- UI 回归：client.test.mjs 现有 harness（自研 React 桩）继续用，新增搜索过滤、详情条展开、黄点标记三条。

## Out of Scope

- 技能市场 / zip 导入（skill-import 技能流程已覆盖）
- 面板内富文本编辑器（SKILL.md 纯文本编辑够用）
- 多选批量操作、拖拽排序
- 白天主题（墨刻米黄 sepia 主题）——先用夜读，日后再说
- 插件改名/换包名

## Further Notes

- 设计稿：`F:\【GikF-Prompt-Desk】\design\panel.html`（墨刻 Inkwell + 夜读），重构 UI 时的像素基准。
- 仓库：https://github.com/Altria102/GikF-Prompt-Desk（main 分支），重构在 feature 分支进行，逐 ticket 合并。
- 现网 30 个技能数据目录在 `~/.dsh/altria-prompt-deck`，重构不能动它的 skills/ 文件；state.json 由新代码按新结构读取（旧键忽略）。
