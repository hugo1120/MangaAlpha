# MangaAlpha（历史兼容镜像仓库）

> **推荐迁移至新官方 Docker Hub 仓库：[`xjogger/mangaalpha`](https://hub.docker.com/r/xjogger/mangaalpha)**

本仓库 `blacktal/fake-komga-115` 为 **MangaAlpha** 的历史兼容镜像仓库。完整功能介绍、部署示例与文档请访问：

- **新 Docker Hub 仓库（推荐）**：https://hub.docker.com/r/xjogger/mangaalpha
- **GitHub 开源仓库**：https://github.com/xJogger/MangaAlpha
- **官网与文档中心**：https://malpha.cc

## 同步与平滑过渡说明

- **镜像内容 100% 一致**：本仓库与 `xjogger/mangaalpha` 由同一次 CI 构建流程同步推送，包含 `linux/amd64` 与 `linux/arm64` 多架构镜像、全部版本标签与 `latest` 的索引摘要（`sha256`）完全一致。
- **持续同步更新**：本旧仓库仍会随新版本发布持续同步更新，现有部署可继续安心使用或按需切换。
- **保留 `/data` 无损切换**：将镜像名从 `blacktal/fake-komga-115` 替换为 `xjogger/mangaalpha` 并保留原 `/data` 数据卷挂载，即可零丢数据平滑过渡（容器入口与 `FK115_*` 环境变量完全不变）。
