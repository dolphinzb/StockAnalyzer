## REMOVED Requirements

### Requirement: 旧 MA 配置读取迁移
**Reason**: 项目不再支持只有顶层 `ma.lines` 的旧配置结构；当前配置已统一使用 `indicators` 段。  
**Migration**: 不提供自动迁移。若配置文件缺少 `indicators` 或其 `ma` 段，系统按默认 MA 配置读取；旧顶层 `ma.lines` 被忽略。
