# Mori API 领域模块

当前源码按 agent、music、memory、persona、response、infrastructure、evaluation 组织；lab/playground 为调试入口。正式路径为 Unified，旧 Graph/Legacy 暂时保留用于兼容和对照。详细边界、验证结果与未完成事项见 [迁移记录](../../../../docs/ARCHITECTURE_V2_MIGRATION.md)。

Agent 编排业务；Music 管理目录、知识、推荐和播放计划；Memory 管理用户记忆；Persona 定义表达原则；Response 校验与交付；Infrastructure 提供模型传输和日志；Evaluation 评估行为。客户端执行仍由 Extension 和 Player Host 负责。
