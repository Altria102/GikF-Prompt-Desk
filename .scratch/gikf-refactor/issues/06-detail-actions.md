# 06: 详情条完整操作——编辑 SKILL.md / 复制技能 / 让 AI 优化

**What to build:** 底部详情条成为技能的完整操作面：「编辑 SKILL.md」在详情条内展开 textarea 编辑并保存（走 save-skill 路由）；「复制技能」一键复制为 `-copy` 新技能并刷新列表；「让 AI 优化这个技能」把 SKILL.md 全文包装成优化请求插入对话输入框。用户改技能从此不离开面板。

**Blocked by:** 03-save-copy-routes, 04-panel-skeleton

**Status:** done-code（agent 完成；「让 AI 优化」的 composer 桥在真机以 setDraft 写入，验收待 ZF）

- [ ] 编辑模式：详情条内 textarea 显示 SKILL.md 全文；「保存」调 save-skill 路由写回，成功提示 + 列表描述即时刷新；Esc 取消；保存失败亮原因
- [ ] 复制技能：调 copy-skill 路由；成功后列表刷新并定位到新技能行（`<name>-copy`）；提示已复制
- [ ] 让 AI 优化：把 SKILL.md 内容 + 优化指令模板（说明这是 DSH 技能、优化 description 与正文结构）插入输入框，用户回车即让 AI 改；插入走既有 composer 桥
- [ ] 测试：编辑保存成功/失败路径、复制后新行出现、优化插入的文本包含技能名与全文；全套通过
