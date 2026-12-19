# 02: state.json 新结构 + 用量记录路由

**What to build:** state.json 只存 `hidden`、`panel`（groups+skills）、`usage`（每技能的 count 与 lastUsed）、`pairings`（技能搭配组合，见 08）。客户端每次成功插入指令后自动上报，面板列表接口返回每个技能的用量数据——用户能在列表里看到「今天 3 次 / 没用过」这样的使用痕迹，旧 state.json 里的多余键被安静忽略。

**Blocked by:** 01-remove-seed-mechanism

**Status:** ready-for-agent

- [ ] state.json 结构：`{ hidden, panel, usage, pairings }`；readState 忽略未知键，不迁移不报错；pairings 初始为 `[]`
- [ ] 新路由 `POST /api/altria-prompt-deck/usage`：body `{ name }`，对已知技能累加 count、刷新 lastUsed（ISO 时间）；未知技能 404；数据目录外路径概念不适用（按名单校验）
- [ ] list/overview 载荷带 `usage: { [name]: { count, lastUsed } }`
- [ ] deck API：`recordUsage(name)` 与 `usageOf(name)`；测试覆盖累加、首次记录、未知名
- [ ] 路由测试：成功累加 200、未知技能 404、GET 405
- [ ] state.json 兼容：现有现网 state.json（含旧 seed 键）读取不报错
