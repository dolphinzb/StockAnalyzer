## REMOVED Requirements

### Requirement: 存量日志文件迁移
**Reason**: 项目不再支持旧日志布局的存量安装；按天日志已成为唯一当前口径，旧文件迁移逻辑不再承载行为价值。  
**Migration**: 不提供自动迁移。历史 `main.log / main.old.log` 文件保留在原位置，由用户或运维按需手工处理；新日志继续写入按天命名的文件。
