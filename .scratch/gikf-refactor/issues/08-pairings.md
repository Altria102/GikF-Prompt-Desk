# 08: 技能搭配——组合管理与一键插入

**What to build:** 面板左栏底部新增「技能搭配」入口，点开切换到搭配管理视图：左栏列搭配组合（新建搭配/返回技能台），右栏展示选中组合的成员列表（按加载顺序、每人一句角色说明）与「＋插入整套指令」主按钮。用户把常用技能组合（如出词引擎+词库+反推）存成命名组合，一次点击把整组 /指令 依次插入输入框，AI 按顺序加载。角色说明自动来自 SKILL.md frontmatter 的新 `role` 字段，组合内可就地覆盖。

**Blocked by:** 02-state-usage, 04-panel-skeleton

**Status:** done-code（agent 完成；唯一遗留：AI 为现网 30 技能补 frontmatter role 的一次性迁移，需 ZF 点头后执行）

- [ ] SKILL.md frontmatter 新增可选字段 `role`（一句话说明技能在工作流中的角色，6–12 字）；解析进 deck 的条目载荷（`entry.role`，缺失为空串）；AI 一次性为现网 30 个技能补全 role 并写回（此为一次性数据迁移，完成后逐个核验）
- [ ] state.json 新增 `pairings: [{ id, name, members: [{ name, note }] }]`；note 空 = 显示 frontmatter role，有值 = 覆盖
- [ ] 客户端：面板模式切换（技能台 ⇄ 搭配），左栏底部「技能搭配」入口（设计稿 design/pairing.html 为像素基准）；搭配列表（名称+成员数）、新建搭配、返回技能台
- [ ] 搭配视图右栏：组合名 + 「＋插入整套指令」主按钮 + 编辑按钮；成员卡按顺序列成员（名 + 角色说明 + 排序上下移 + 移除）；「＋添加成员」从全部技能中选；「删除搭配」两步确认
- [ ] 插入整套：按成员顺序把每条 `/skill-name ` 依次插入输入框（走既有 composer 桥），插入前逐个 /check 校验，失效成员跳过并在提示里说明
- [ ] 路由：state.json 的 pairings 读写并入 PANEL_PATH（不改路由面）；搭配增删改成员排序均通过既有 panel 路由持久化
- [ ] 客户端测试：模式切换、新建搭配、添加/移除/排序成员、插入整套的顺序与 /check 跳过逻辑、note 覆盖 role 的显示优先级；全套 node --test 通过
