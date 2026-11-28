# 项目最高指示

1. **薄实现。** 优先组合、复用各家模型与其原生 harness 配合形成的能力，保留模型熟悉的工具定义和调用语义。避免另造一套 harness，迫使模型重新学习已有能力的定义和用法，拖累模型表现。
2. **严密抽象，让上层调用无感。** 每层只守自己的契约。Viewer 专注前端与调度；app-server 包装层专注接口和原语的翻译。后端方言在适配边界内消化，Viewer 的产品约定留在 Viewer。任何一层都不应膨胀为接管其他层职责的 harness。
3. **克制资源，禁止内存与磁盘写放大。** 所有状态集合、队列与缓存必须绑定明确生命周期并在终态、断连或归档时回收，严禁无界堆积；持久化遵循增量追加或按实体分片，严禁在流式 delta 或高频状态变更中全量重写历史文件、重复拷贝整段上下文，或引入超线性扫描与回溯。

# UI

桌面界面仅面向宽屏。手机端使用独立、简洁的界面，优先支持 Android Chrome；复用现有后端与多设备互通，不将桌面布局直接压缩为手机版。

# 运行时发布与防失步约定

- 修改 `web/` 或 `shared/` 后必须运行 `npm run build` 更新 `dist/`。
- 涉及 `antigravity-acp-exoskeleton`（`antigravity-app-server` 或 `peer-bridge`）联动修改时，禁止单独手工拷贝文件；必须通过 `node /home/andantex/projects/antigravity-acp-exoskeleton/scripts/deploy-viewer-runtime.mjs` 原子同步双端产物并跑通已安装组合冒烟测试后再提示重启 `codex-viewer`。
