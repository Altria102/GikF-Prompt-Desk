# 03: 技能写回与复制路由（save-skill / copy-skill）

**What to build:** 宿主侧新增两条写路由，为详情条内的「编辑 SKILL.md」「复制技能」功能提供通道。save-skill 把客户端编辑的 SKILL.md 内容写回该技能目录（校验路径必须落在数据目录内）；copy-skill 把某技能文件夹整体复制为 `<name>-copy`（重名自动 `-copy-2`、`-copy-3`）。两条路由都拒绝越界路径。

**Blocked by:** 01-remove-seed-mechanism

**Status:** ready-for-agent

- [ ] `POST /api/altria-prompt-deck/save-skill`：body `{ name, content }`；name 校验合法技能名 + 名单内存在；写回 `<skillsDir>/<name>/SKILL.md`；成功 `{ ok: true }`；越界/非法名 403/400
- [ ] `POST /api/altria-prompt-deck/copy-skill`：body `{ name }`；复制整个技能目录；目标名冲突时自动 `-copy`、`-copy-2`…；成功返回新技能名；源不存在 404
- [ ] 复制时排除与 SKILL.md 无关的临时文件不复制？——不排除，整目录字节级复制（与 open-dir 一致的简单语义）
- [ ] 路由测试沿用桩宿主模式：写回成功/越界 403/未知名 400；复制成功返回新名/重名自动后缀/源缺失 404/越界 403
- [ ] 写回后 list() 立即反映新内容（无缓存）
