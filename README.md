# GikF-Prompt-Desk

画图技能台 DSH 插件：数据目录即名单，把插件自带与自建的技能注册给 DeepSeek Harness。

- 右栏技能台面板：分组、开关、备注、局部刷新
- 技能数据目录即名单：放进去就被扫描注册，删掉即消失
- 「打开目录」走宿主路由直接弹文件管理器
- 自带工厂模板（出厂/出厂·已改/自定义三态徽章），可一键恢复出厂

## 安装

把本目录 link（或复制）进 DSH profile 的 `node_modules`，包名 `@local/altria-prompt-deck`：

```powershell
New-Item -ItemType Junction -Path "<profile>\node_modules\@local\altria-prompt-deck" -Target "<本目录>"
```

重启 DSH 后在插件管理里启用。

## 测试

```powershell
npm test   # node --test
```