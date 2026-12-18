# 07: 收尾——description 质量黄点 + 分组状态记忆 + 打磨

**What to build:** description 过短（<20 字）的技能行上画黄点（悬停提示「description 太短，AI 不好选它」）；分组导航当前选中组与折叠状态存 state.json，下次打开保持；详情条展开状态同理。此票是全部功能落地后的体验打磨票。

**Blocked by:** 05-search-usage, 06-detail-actions, 08-pairings

**Status:** done-code（agent 完成；descShort 黄点 + ui 记忆 + 设置页提示已落地；全链路真机手动验收与 git 推 main 待 ZF）

- [ ] list/overview 对 description <20 字的技能标 `descShort: true`；行名旁黄点（--color-warning-fill），title 说明原因
- [ ] panel state 增存 `ui: { activeGroup, sortMode }`；面板打开时恢复上次选中分组与排序态
- [ ] 详情条选中技能名记忆（刷新面板后重新展开上次看过的技能，若仍存在）
- [ ] 设置页瘦身：删除出厂相关卡片后仅剩数据目录说明 + 打开目录 + 使用提示（数据目录即名单，AI 放文件即导入）
- [ ] 全套测试 + 手动验收：开面板、搜、切组、开关、插入、编辑保存、复制、让 AI 优化、搭配插入整套全链路走通
- [ ] git 提交并推送 GitHub main
