# P0 验证记录与备份恢复操作

## 已验证

- 新增 SQLite 一致性备份与 JSON 快照、SHA-256 清单、恢复前摘要及结构校验。
- 恢复只接受新文件，拒绝覆盖现有数据库；既有备份目录也不能被覆盖。
- JSON 旧版数据追加升级；损坏、结构异常和未来版本拒绝加载，不重建覆盖原文件。
- SQLite 使用 user_version=1，拒绝修改未来版本，保留原有表和记录。
- 当前工作区数据库已完成快照→新文件恢复→升级打开→逐表内容摘要比对，共 10 张原有表全部一致；原库未被恢复操作覆盖。该验证不代表生产客户数据的灾备验收。
- 备份回归同时覆盖 SQLite / JSON 的客户、抑制名单、账本、草稿、任务及审计，另验证损坏备份拒绝恢复。

## 环境阻塞

- 当前进程没有搜索 Key，也没有可用模型 Key，因此未执行付费实网搜索或模型调用。
- 本机后端监听被环境拒绝：listen EPERM 127.0.0.1:5181。无法在此环境进行真实浏览器全链路和网络端口测试。
- 真实发送和回写需操作者在自己的邮箱中完成；本轮没有代发邮件。
- 远端 CI 状态以提交对应的 GitHub Actions 记录为准，不以本地子集测试代替。

## 备份与恢复

需要 Node >=22.16。备份含客户、邮箱和审计数据，默认只允许当前用户读取，请选择受控存储路径。JSON 建议暂停服务后备份；SQLite 使用在线一致性备份 API。

```bash
npm run storage:backup -- backup ./data/leadpilot.db ./data/backups/manual-001 sqlite
# JSON 存储时使用：
npm run storage:backup -- backup ./data/leadpilot.json ./data/backups/manual-json-001 json

# 恢复目标必须不存在；先恢复到独立文件验收，不覆盖运行中的原库。
npm run storage:backup -- restore ./data/backups/manual-001 ./data/restored-check.db
```

验收恢复副本后，停止服务，再通过 LEADPILOT_DB_PATH 指向已检查的副本重启；保留原库用于回滚。备份工具不替用户自动替换生产数据库。应另行验证异地存储、恢复时效、密钥与权限配置，以及真实数据规模下的恢复耗时。
