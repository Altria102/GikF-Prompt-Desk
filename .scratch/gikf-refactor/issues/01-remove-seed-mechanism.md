# 01: 删除出厂种子机制，技能唯一来源改为数据目录

**What to build:** 面板打开后直接列出数据目录 `~/.dsh/altria-prompt-deck/skills/` 里的技能——目录里有什么就显示什么，没有播种、没有恢复出厂、没有出厂/自定义徽章。AI 往目录放 SKILL.md 文件即完成导入，删文件即卸载。用户看到的列表就是磁盘此刻的样子。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] deck.js：seed/restore/templateDir/orIGIN_*/SOURCE_*/fingerprint 全部移除，deck 对象面缩为 `{ list, overview, get, has, setHidden, hidden, panel, savePanel, dataDir, skillsDir, statePath }`；list() 读取时忽略 state.json 里的 seeded/seedVersion/seedFingerprint 旧键
- [ ] routes.js：RESTORE_PATH、restoreHandler、buildRestorePayload 删除，路由表只剩 list/check/detail/hidden/panel/open-dir
- [ ] index.js：templateDir 注入移除
- [ ] client.js：postRestore、RestoreSummary 组件、SourceBadge 三态徽章、设置页「恢复出厂」卡片、「重新扫描」按钮删除
- [ ] `skills/` 工厂模板目录删除；test/seed.test.mjs 删除；deck/routes/client 测试中 seed 相关断言清理
- [ ] 全套测试通过（node --test），删除后 `npm test` 无 seed/restore 残留引用（grep 验证）
