# Architecture

## 1. 总体数据与请求流（v3）

```text
浏览器（书架 / 电纸书壳 /eink / 历史 / 阅读器 / /kobo-send / /account / /admin） · 官方 Android 客户端 · Kobo 设备 · Mihon / Koharia · KOReader (OPDS) · AI Agent
       │  Session Cookie / HTTP Basic Auth / Bearer & X-API-Key / Kobo Token
       ▼
internal/httpserver (authMiddleware + UserScope RBAC + SPA + /eink + /reader + /kobo/* + /kobo-send + /admin/api + /api/agent/v1 + /api/v1,/v2 + OPDS)
       ├── SQLite 主库（WAL + _txlock=immediate；多用户、设备注册、书库/联合库、FTS5、进度/墓碑、Kobo 同步与页映射、多源元数据）─ internal/database
       ├── 繁简与日文异体字折叠字表（OpenCC 4,543 组） ─────────────────── internal/cjk
       ├── Bangumi 离线索引库 + 实时授权客户端 + 代理 + 单向追踪器 ──────── internal/bangumi
       ├── 多源元数据市场、纯 Go 流式解压、只读 Sidecar、映射包与 SSRF 防护 ─ internal/extmeta
       ├── 蜂窝计量网络守卫（控制远程离线包手动确认与定时跳过） ─────────── internal/netguard
       ├── 多源递归扫描器（含 115 / 本地与 SMB / WebDAV 空根目录保护） ──── internal/scanner
       ├── 单库与联合库自动化定时流水线 ────────────────────────────────── internal/pipeline
       ├── 统一归档读取器（ZIP / RAR / PDF 按页流式与批量渲染） ────────── internal/archive
       │     ├── 115 Open API（downurl + Range 分块缓存） ─────────────── internal/oneonefive + internal/cache
       │     ├── WebDAV（令牌桶限速 + HTTP Range + 分块缓存） ─────────── internal/webdav + internal/cache
       │     └── Local / SMB FS（*os.File 原生直读，跳过 Range 缓存） ─── internal/localfs
       ├── Kobo 同步规划、纯 Go KePub 转换引擎、QPS 队列与 LRU 缓存 ────── internal/kobo
       ├── 系列封面（外部源 / Bangumi 懒加载缓存与首卷回退） ────────────── internal/thumbnail
       ├── 单部/系列归档维护、全平台脱敏诊断与 24h 跨平台更新检测 ───────── internal/maintenance + diagnostics + updater
       └── Android 客户端本机模式（gomobile bind + SAF + 蜂窝桥接 + 局域网）─ mobile + android
```

核心铁律（所有后续开发必须严格遵守）：**扫库只读目录与文件名，初始元数据与封面只从离线数据库与已缓存数据获取；严禁在启动、扫库、离线元数据刮削、书架/详情浏览或 Kobo 同步清单计算过程中隐式打开或读取任何漫画归档内部字节（包括本地与 SMB 挂载书库）**。一切必须读取归档内部字节才能获得的信息（页表索引、`ComicInfo.xml`、归档第 1 页封面、KePub 转换等），只在用户真正打开/阅读该文件时顺带按需读取并缓存，或由管理员显式触发批量任务 / 用户主动触发 Kobo 转换 / 主动开启可选定时选项时才执行，以保障超大型网络书库的入库与浏览速度。

## 2. 鉴权、多用户分权与会话安全

1. **初始化与强制设密**：服务端通过 `auth_admin` / `users` 表判定是否已完成主管理员初始化（`HasAdmin`）。未初始化时仅 `GET /health`、`/setup`、公开静态资源与 `POST /api/v1/claim` 可访问；初始化完成（或通过 `FK115_ADMIN_USERNAME` + `FK115_ADMIN_PASSWORD` 首次启动自动预设）后永久关闭。
2. **1 主管理员 + N 普通用户（`UserScope`）**：
   - 普通用户仅由管理员在 `/admin` 创建与授权（禁止自助注册与自行改名）；后台管理接口、元数据写操作、任务/诊断、明文加密密码本、Kobo 转换队列（`/admin/api/kobo/queue`）、系统参数配置（含 `low_bandwidth_policy` 与 `kobo_*`）及 `/api/agent/v1/*` 均由 `requireAdmin` 拦截返回 `403`。
   - `/admin/api/me/devices`、`/admin/api/me/kobo/*`（设备配置、同步链接轮换、`kobopatch` 向导与列表预转换）及 `/admin/api/kobo-send/*` 为按当前已登录用户 `UserScope` 隔离的个人端点。
   - 所有目录、搜索、详情、封面、进度、墓碑、历史、收藏夹、阅读列表、客户端设置、SSE 与 Bangumi 追踪查询均通过 `database.UserScope`（`user_id`、书库白名单 fail-closed、`allow_nsfw` / `show_nsfw`）严格隔离。
   - SPA 与内置阅读器状态变更请求附带 `X-FK115-User-Id` 校验防切号错写；受权限保护的正文页图与占位封面回退（含 `u` 不匹配请求）强制携带 `Cache-Control: private, no-store`，系列与单卷真实封面在携带经服务端核验的 `?u=<userId>&v=<coverVer>` 且当前账号未开启 NSFW 显示时返回 `private, max-age=300, must-revalidate` + `ETag`（未带作用域或开启 NSFW 显示的账号返回 `private, no-cache` + `ETag`）；未登录态与公开接口不暴露版本号或代号。
3. **认证凭证、Kobo 令牌与防护**：
   - **Session Cookie**：`fk115_session` 与兼容 Cookie `KOMGA-SESSION`（`HttpOnly`, `SameSite=Lax`，HTTPS 下经可信代理 `FK115_TRUSTED_PROXIES` 自动启用 `Secure`），支持滑动续期；数据库仅存 `SHA-256(token)`。
   - **API Key**：支持 `Authorization: Bearer <key>` 与 `X-API-Key: <key>`，按用户独立管理与吊销；数据库仅存 `SHA-256(key)`。
   - **HTTP Basic Auth**：兼容 Mihon、Koharia 与 KOReader OPDS；内存维护短时凭据摘要缓存避免高并发图片流重复触发 `argon2id`；登录与 Basic Auth 均具备双层 Per-IP / Per-Account 限流与退避，状态变更校验同源 CSRF。
   - **Kobo 同步令牌（`/kobo/{token}/...`）**：每个 Kobo 设备拥有独立随机令牌（`kobo_devices.token_hash` 仅存 `SHA-256` 摘要，停用账号即时拒绝访问）；路由所有响应固定 `Cache-Control: private, no-store` 与 `Referrer-Policy: no-referrer`，请求日志与数据库错误日志自动将路径脱敏为 `/kobo/{token}`。

## 3. 多存储源、联合库、加密归档与隐藏隔离

- `libraries` 表通过 `provider_type`（`115` | `local` | `webdav` | `union`）、`webdav_account_id`、`root_path`、`enabled` 区分来源与可见性：
  - **115 网盘（`115`）**：完全保留 v1 的 `id.Library` / `id.Series` / `id.Book` 公式，支持分页增量遍历与空根目录防清空保护，旧库原地升级 100% 保留进度与缓存。
  - **本地与 SMB 挂载目录（`local`）**：`root_cid` 为 `"local:" + cleanRootPath`；优先复用 `DirEntry.Info()` 减少 SMB 元数据放大；根目录返回 `0` 项且已有书籍时拒绝提交扫描；归档读取直接使用 `*os.File`（`io.ReaderAt`）跳过 Range 分块磁盘缓存。
  - **WebDAV（`webdav`）**：支持多账号配置（CloudDrive2 / OpenList / NAS），令牌桶限速同时约束 `PROPFIND` 与 `FetchRange`，支持瞬断重试、重定向 Range 保留与空根目录保护。
  - **分层叠加联合库（`union`，OverlayFS 风格）**：按优先级将多个物理子库物化叠合为单一逻辑库（`union_layers` / `union_series_sources` / `union_book_sources`），按归一化相对路径对齐、卷级互补叠加、同名上层覆盖，读取失败透明回退下层副本；物理子库对前台隐藏，子库手动扫完自动静默刷新所属联合库；阅读进度双向回写底层单册，解散无损保留；任意物理源为 NSFW 时保守继承 `is_nsfw = 1`。
  - **普通与加密归档按页流式读取（`internal/archive`）**：纯 Go 支持普通及非固实加密 ZIP（ZipCrypto / WinZip AES-128/192/256）与 RAR4/RAR5（`-p` / `-hp`），保持 HTTP Range 按页流式解密；ZIP 建索引阶段延迟解析局部文件头 `DataOffset`（索引仅记录 `ArchiveIndex` 并在读页时按需定位偏移与缓存近期目录），并发 `ListPages` 经 `singleflight` 合并去重（按版本、逻辑书库与显式密码上下文隔离）；Range 分块落盘具备 `1.5s` 写盘宽限（`rangeWriteGrace`），写盘超时时仍允许当前活跃请求使用已拉取分块；网页阅读器解锁后按同文件夹自动复用密码，明文密码本仅主管理员可在后台查看或清空。
  - **PDF 按需索引与逐页读取**：扫描仅识别扩展名。显式阅读或管理任务从文件尾部定位交叉引用，以版本化条目复用 `zip_indexes`。联合库按物理副本缓存索引和渲染页。标准 OPDS 单册详情使用已知页数，冷缓存通过独立阅读入口建索引。KOReader 章节元数据与 Komga 页列表按需建索引。
  - **PDF 图像直抽与 WebAssembly 渲染**：单图页优先直抽原始 JPEG 或解码为 PNG，空白页按原页比例生成。复杂页和空用户密码加密 PDF 使用懒初始化的 PDFium 实例池，使用 `io.ReaderAt` 回调读取，长边上限 2200 像素（并支持 `RenderPDFPages` 批量复用跨页渲染服务于 Kobo 显式转换）。渲染结果落盘在 `cache/pdf-pages`，与归档页共享缓存统计、容量和清理操作。非空打开密码返回 `PDF_PASSWORD_NOT_SUPPORTED`。
  - **隐藏书库（`enabled = 0`）**：保留全部数据与缓存，在前台、Komga API、OPDS、阅读器直链（统一返回 `404`）及扫库/刮削任务中彻底隔离，隐藏瞬间自动取消进行中任务。
- **SQLite 并发写入与新增表结构**：主库启用 WAL 模式并在 DSN 中配置 `_txlock=immediate`，确保写事务在并发场景下（如后台 FTS5 回填与联合库刷新并行）正确等待 `busy_timeout` 而非立即抛出 `SQLITE_BUSY`；新增表包含 `user_devices`（按账号电纸书设备注册表）、`kobo_devices`、`kobo_device_entitlements`、`kobo_uploads`、`kobo_comic_page_maps`，并在 `users` 扩展 `low_bandwidth_mode`、`collections` 与 `readlists` 扩展 `kobo_sync`。

## 4. 多源元数据刮削中心（`internal/bangumi` + `internal/extmeta`）与 NSFW 隔离

1. **多规则漫画目录名清洗器（`parser.go` + `internal/cjk`）**：
   - 基于 OpenCC 4,543 组繁简/台湾异体字/日文新字体折叠字表做统一归一化；
   - 支持双序多方括号提取、`x` 合著切分、括号内外双标题、中英边界切分、扫图组/压制/平台尾部噪点清洗与 `台版 / 特别篇 / 单行本` 子目录父级回溯。
   - `+` / `&` 合集标题仅在完整标题吻合或各部分同属一部作品正式标题/别名时才自动匹配，防串书。
2. **内置 Bangumi 离线 SQLite 索引与实时授权客户端（`internal/bangumi`）**：
   - 默认指向与官方 100% 同构的中文简介增强镜像（`zh_cn`：`xJogger/bangumi-archive-zh`），可随时切换 `official`（`bangumi/Archive`）或 `custom` 源；支持每周/每月定时检查更新并自动增量 diff 同步未锁定字段。
   - 离线包回刷按已有 Bangumi Subject ID 更新系列，包括手动和 Agent 绑定。固定绑定的单行本仅刷新简介、发行日期和 ISBN，遵守字段锁、非空保护和多源优先级，并保留绑定与封面。
   - 启动时若 `terms_schema_version` 落后自动在事务内重建 `bgm_terms` 词表；支持匹配评分明细与 Top-3 近失候选展示。
   - `api.bgm.tv/v0` 客户端支持按关键词或 Subject ID 实时搜索绑定；当当前用户（或回退借用主管理员）已绑定 Bangumi OAuth / PAT 且满足 `EffectiveShowNSFW()` 时，携带授权检索 NSFW 条目并拉取封面（落实 5 道防泄露防线）；每用户独立 Bangumi 单向进度追踪器支持 OAuth 2.0 自动续期。
   - 单向追踪器在至少一卷或一话的阅读进度标记为 `completed = true` 后计算可同步进度。按识别出的卷或话分别更新 Bangumi 收藏的 `vol_status` 和 `ep_status`。
   - 独立网络代理配置统一作用于 Bangumi、元数据市场/离线源/封面抓取与 GitHub 更新检测，不影响 115 / WebDAV 直连流量。
3. **多源扩展元数据引擎（`internal/extmeta`）与存储模型**：
   - **声明式元数据市场与只读 Sidecar**：支持订阅 `mangaalpha-repo-v1`（`repo.json`）或接入本地/远程 SQLite（纯 Go 流式解压 `.zst`/`.gz`/`.zip`），以只读模式打开 `mangaalpha_meta_v1` 单表或 `gallery_v1` 四表上游库并在旁构建 FTS5 + 封面 SHA-1 Sidecar 索引；支持标签翻译词典（`tag_translation_text_v1`，`zh` / `bilingual` / `raw`）、已缓存的归档内嵌元数据线索（`ComicInfo.xml`，严禁刮削阶段隐式拆包读取归档）与社区脱敏映射包（`mangaalpha_mapping_v1`，兼容空包零报错同步）。
   - **三张配置表与统一任务历史**：`metadata_repos`、`metadata_sources`、`library_metadata_sources`（按顶层书库配置 `#1 → #2 → ...` 顺延链，跳过联合子库）；所有离线源未命中时由已启用映射包兜底，默认纯离线极速匹配，显式开启后才允许单线程限速防封熔断在线补全；批量刮削与任务记录统一持久化在 `bangumi_scrape_runs`（扩展多源运行以 `ext_` 前缀标识），无已就绪离线源时预检拦截。
   - **`series_metadata` 扩展字段与 `match_origin` 保护**：记录 `ext_source_id`、`ext_entry_id`、`ext_cover_url`、`ext_cover_path` 与 `match_origin`（`auto` / `mapping` / `manual` / `agent`），所有自动批量刮削与增量同步（含 `force`）均严格保护 `manual`、`agent`、升级存量绑定及 `*Lock` 锁定字段。
   - **系列层分卷元数据聚合**。从已落库的 `book_metadata` 计算 `series_books_metadata` 和 `series_book_tags`，供 Komga `booksMetadata`、书架详情及标签检索使用。聚合去重作者和标签，取最早有效发行日和按卷序首个非空简介。迁移和后续更新均在 SQLite 中完成，无需读取漫画归档。
   - **防 SSRF 网络客户端与脱敏诊断（v3.2.1）**：统一拦截字面量私网/回环/链路本地/CGNAT/Fake-IP URL 及内网主机名；直连模式下对合法公网域名的本地 DNS 解析跳过 `0.0.0.0`/`::` 占位，放行标准透明代理 Fake-IP（`198.18.0.0/15`、`fc00::/18`，双栈优先拨号非 Fake-IPv6），并拒绝混合真实私网 DNS 防 Rebinding；外部封面具备限速、并发上限 2、魔数校验、URL 版本化缓存、指数退避熔断与失败自动回退已缓存首卷缩略图或占位图（绝不在封面请求中隐式拆包）；仓库订阅、源同步与封面异常均记录脱敏 `diagnostics` 事件并返回清晰中文分类提示。详见 [docs/METADATA_SOURCES.md](METADATA_SOURCES.md)。
4. **NSFW 分级规则与按账号控制**：
   - Bangumi 命中条目严格依据官方 `nsfw == true` 标记；`gallery_v1` 仅当 `category`（忽略大小写）严格等于 `"Non-H"` 时判为非 NSFW；未匹配条目通过 `InferPathNSFW` 辅助识别显式成人目录词；支持 `nsfwLock` 手动锁定。

## 5. 内置书架、简体中文阅读器、OPDS、客户端生态与 Agent 接口

- **内置书架、电纸书壳、发送到 Kobo 与管理后台 SPA（`internal/httpserver/static/ui/` + `static/eink/`）**：
  - 全局管理（`/admin`，7 个全局 Tab）与个人设置（`/account`，个人密码、API Key、NSFW 视图、设备登记与电纸书开关、Kobo 设备管理、省流个人开关、书架/首页显示数量偏好、Bangumi 追踪器与油猴脚本）分离；支持自动昼夜主题与小鱼图标同步、阅读历史时间线（`/history`）、收藏夹（`/collections`）与阅读列表（`/readlists`）、书架顶部/底部双分页栏与页码直跳、翻页/切库自动滚顶及无限滚动返回锚点恢复（最多回填 5 页）、自定义弹窗（`confirmModal`）、移动端适配与空闲零轮询；服务端启动期对内嵌静态前端资源执行内存 `gzip`（Level 9）预压缩，内容哈希静态资产（`/ui/app.js?v=<hash>`、`/ui/app.css?v=<hash>`、`/ui/mangaalpha-icon*.png?v=<hash>`、`/ui/codename-subset.woff2?v=<hash>`、`/eink/assets/*?v=<hash>`、`/ui/eink-login.*?v=<hash>` 与 `/reader/assets/*`）统一响应 `ETag`/`HEAD` 与 `Cache-Control: public, max-age=31536000, immutable`。
  - **电纸书壳（`/eink`）**：面向电子墨水屏与低性能浏览器的纯黑白零滚动 ES5 页面，采用底部 5 Tab 栏与 `36px` 精简单行顶栏、按 `0.70` 竖版比例反推行列的 `4px` 净缝密铺大封面网格（无外框 `1px` 贴图细边、原色等比居中并支持小图放大、底部单行标题与卷数/进度左右对齐；冷封面与无封面借由 `?placeholder=0` 统一展示纯白 `1px` 虚线框并随翻页取消、零隐式拆包），`/eink/libraries` 直接展示可见漫画网格并支持书库切换、排序、合并同名及详情多版本切换，官方 Android App 右上角直达 `/__android/settings` 模式设置，普通浏览器可切回标准版；配合 `user_devices` 与 `fk115_device_id` Cookie 自动将已标记电纸书的访问从 `/` 引导至 `/eink`。
  - **发送到 Kobo（`/kobo-send`）**：从账号设置（`/account`）页头或 Kobo 书库同步卡片（`/account#kobo`）打开独立上传页，支持按账号配额上传 `.epub` / `.kepub.epub`（默认单本上限 `200 MiB`、单用户配额 `5 GiB`），自动提取元数据与封面并转为 KePub 推送至个人全部或指定 Kobo 设备。
- **单篇（One-shot）详情**。单册单篇（One-shot）在原有 `/series/{id}` 上展示系列与单卷详情，继续使用同一单册的进度和权限。管理员在同一表单编辑两层元数据，后端在同一事务提交。详情只使用数据库和已缓存数据。
- **内置简体中文阅读器（`/reader/*`，`web/reader/` + `scripts/build-reader.sh`）**：基于上游 `Suwayomi/Suwayomi-WebUI`（`MPL-2.0`，锁定 `r3592`）构建，默认简体中文与纯黑画布，支持并行预加载入口数据、浏览器端自动裁切白边/黑边（手机 `< 900px` 默认开启、桌面默认关闭）、加密包弹窗解锁、以及通过 `GET /api/v1/books/{bookID}/load-status` 实时展示网络串流加载进度。
- **三态省流模式与冷封面预算控制（`internal/httpserver/low_bandwidth.go` + `internal/thumbnail`）**：
  - 支持管理员三态策略（`low_bandwidth_policy`: `off` | `default_on` | `force_on`）与用户个人开关（`users.low_bandwidth_mode`）；命中省流时由受限并发工作池（`2~4` 核、最大解码像素 `40,000,000`）重采样页图至最大宽度 `1280px`、JPEG 质量 `75%`（仅在输出更小时生效），缓存 `5 分钟` 并附带 `X-FK115-Low-Bandwidth: 1`；保留 `/api/v1/books/{bookID}/pages/{pageNumber}/raw` 输出无损原图；单页慢加载（`> 3.5s` 且 `>= 1.5 MiB`）提示本卷临时开启省流。
  - 网页 / Komga / OPDS 缩略图接口通过 `waitForThumbnail` 限制前台 HTTP 最长等待 `4s`、后台以 `20s` 预算继续完成下载并落盘缓存；网页 SPA 携带 `defer=1` 时前台超时返回 `503`（`Retry-After: 2`、`X-FK115-Cover-Status: warming`）并最多自动重试 3 次破缓存、最终回退占位图，非 `defer=1` 客户端继续返回占位图。Kobo 原生封面同步取图不受上述 `4s` / `20s` 预算约束。Bangumi 匿名封面可见性校验使用独立限速器避免被刮削限速排队阻塞。
- **Kobo 无线书库同步与纯 Go KePub 转换引擎（`internal/kobo` + `internal/httpserver/kobo*.go`）**：
  - **设备与范围**：支持按账号管理多台 Kobo 设备（内置 19 款 KCC 黑白/彩墨预设机型、自定义分辨率、自动识别 `x-kobo-devicemodel` 一键采用、仅同步未读选项）与收藏夹/阅读列表 `koboSync` 开关；通过 `100` 条游标分页（`x-kobo-synctoken` / `x-kobo-sync: continue`）及无游标重放实现稳定全量/增量同步。
  - **纯 Go 转换与进度映射**：漫画归档（ZIP/RAR）与 PDF 批量渲染（`RenderPDFPages`）按设备参数裁边、切分/旋转/保留宽幅双页、调节 Gamma 与彩墨消彩虹纹后输出定版 KePub；上传文字 EPUB 通过 HTML 解析注入 `koboSpan` 并规范包结构；拆页映射持久化至 `kobo_comic_page_maps`，支持跨页双向换算阅读百分比、章节位置及 `book_read_progress_tombstones` 未读重置同步。
  - **队列与缓存**：后台 `1 QPS`（可配 `kobo_convert_qps`）转换队列在设备发起实际下载时支持即时提权抢占；成品缓存于 `<DataDir>/kobo-cache/` 并受 `10 GiB`（可配 `kobo_cache_max_gib`）LRU 上限管控，用户上传文件隔离于 `<DataDir>/kobo-uploads/`；`kobopatch` 向导与 `kobo_offline_compat_enabled`（默认 `false`）提供可选的实验性离线兼容桩。
- **大书库 SQLite 查询索引护栏与 Koharia / Mihon 深度兼容**：
  - 独立无内容 FTS5 倒排索引配合 OpenCC 4,543 组字表，实现大库繁简/日文异体字毫秒级检索且非阻塞后台分批构建；
  - **书库浏览缓存架构与后台预热（`internal/database/shelf_cache.go` + `catalog.go`）**：
    - `series` 表通过触发器维护 `books_count` / `sort_modified_at` / `sort_created_at`，`shelf_revision` 通过触发器（仅在 `bulk_mode=0` 时）跟踪 `catalog` 与 `progress` 修订号，并配合 `singleflight` 合并并发冷加载与分块 `IN` 批查消除大库慢查询；
    - **`groupedShelfCache` 合并代表 ID LRU 缓存**：进程内设置字节上限 `32 MiB`（`groupedShelfMaxBytes`）、最多 `32` 条目（`groupedShelfMaxItems`）的 LRU 缓存（单条超限则跳过不入缓存），按 `VisibilityCacheKey` + `libraryID` + 规范化排序键（`groupedShelfSort`）缓存已合并代表 `seriesID` 切片，由 `shelf_revision.catalog` 校验失效（并在 `SeriesByIDs` 回表前后二次校验修订一致），覆盖 `lastModifiedDate`、`createdDate`、`bgmRank`、`bgmScore`、`metadata.titleSort` 5 种常用排序的升/降序以及全部分页尺寸与页码；
    - **单库总数缓存与带筛选合并单次扫描 CTE**：无额外筛选条件的单书库未合并列表通过 `cachedLibrarySeriesCount` 按 `VisibilityCacheKey` + `libraryID` + `nsfwMode` 缓存总数（受 `shelf_revision.catalog` 校验并在 SQL 内复核顶层可见性）；带筛选条件或无法走代表 ID 缓存的合并查询在 `querySeriesPage` 中使用 `WITH grouped AS MATERIALIZED` 配合 `_page AS MATERIALIZED` 与 `_total` 完成单次扫描与精确总数统计（含空页与越界页）；
    - **后台防抖预热（`WarmShelf`）**：以 1 秒周期检查 `shelf_revision`，跳过批量写入期（`!rev.bulk`）并在修订稳定 1 秒后预热；启动及每次 `catalog` 变更后预热在读 `BooksPage`、全库常用排序（含合并与未合并）、前 16 个已启用顶层书库（含合并与未合并，同步填充 `groupedShelfCache` 与 `cachedLibrarySeriesCount`），以及全库计数与筛选维表。
  - **无 `sqlite_stat1` 索引护栏（`detail_query_plan_test.go`）**：强制单系列 `BooksPage` 与 `SeriesDetailSummary` 走 `idx_books_series_eff_number` 并使用 `+b.library_id` / `NOT EXISTS (... +is_nsfw=1)` 避开低选择性扫描；强制 `bookshelfVersions` 走 `idx_series_metadata_bgm_id` + `CROSS JOIN series` + `+gm.is_nsfw=0` 并以 `json_each` 驱动 `lastRead`；强制 `BooksWithExternalCover` 按 `book_cover_candidates` 主键 `book_id` 定位；
  - 递归下降检索解析器（`internal/database/search.go`）支持 `(<q>) OR tag:(<q>)`、`AND`/`OR`/`NOT` 与 `sort=relevance`；
  - `book_read_progress_tombstones`（90 天墓碑）+ HTTP `gzip` + Komga SSE（`/api/v1/sse/v1/events`）确保数十万册大库增量同步流畅。
- **双入口 OPDS v1.2 + OPDS-PSE（`internal/httpserver/opds.go`）**：提供面向 `opdsforcomic.koplugin` 的 `/api/opds/v1.2`（0-based `pse:lastRead`、零提前建索引、前后章节导航）与标准 Komga `/opds/v1.2/catalog`（1-based `pse:lastRead`、OpenSearch、`?convert=jpeg` 按需转码）。
- **定时自动化流水线（`internal/pipeline`）**：按服务器本机时区每日/每周串行执行「扫库（联合库可勾选子库）→ 联合刷新 → 多源元数据增量刮削 → 缺封面未匹配作品自动补首卷封面（自动跳过已绑定外部封面作品）」。
- **Agent 专用接口（`/api/agent/v1/*`）**。`agent.go` 提供设备授权、能力清单、概览、书库 CRUD、系列分页与最多 200 条操作的批处理。`agent_extmeta.go` 提供脱敏的扩展源及优先级链查询、候选搜索、绑定与清除，以及多源刮削任务启动和查询。`manifest` 与只读 `guide`/`playbooks` JSON 端点统一返回 `feedback` 脱敏 GitHub Issue 引导契约；任务取消沿用通用任务接口。[Agent API 参考手册](AGENT_API.md)
- **Bangumi 排名与同名合并**。`/admin/api/bookshelf/*` 按正数 `bgm_subject_id` 为网页书架分组合并，官方 Android 客户端内的书架沿用同一视图。真实 ID 与进度按原系列保存，Komga v1/v2 与 OPDS 客户端按原系列展示。

## 6. 脱敏诊断、跨平台更新、纯 Go 构建与官方 Android 客户端

- **全平台脱敏诊断（`internal/diagnostics`）**：白名单结构化事件本地轮转存储于 `<DataDir>/diagnostics/`（自动脱敏 URL、凭据、Token、Cookie、API Key、原始 IP 与私人路径；`ClassifyError` 分类前先剥离 URL 防文件名误判），覆盖扫描、归档、WebDAV、Bangumi、扩展元数据（`extmeta_repo` / `extmeta_sync` / `extmeta_cover`）、更新检测与启动失败。
- **跨平台版本更新检测与蜂窝计量保护（`internal/updater` + `internal/netguard`）**：`internal/updater` 每 24 小时检查 GitHub Releases 并复用服务端网络代理配置；桌面端（Windows 与 Linux/macOS）自更新重启自动锁定透传已解析的 `--data-dir`，Unix `symlink_current` 布局在 `releases/` 同挂载点暂存下载包防跨盘 `EXDEV` 并在根目录原子替换 `current` 软链。Android 远端模式由原生层检查并在蜂窝网络跳过自动检查、下载确认；本机模式经 `mobile.SetNetworkMetered` 将计量网络状态桥接至 `internal/netguard`，使 Bangumi 与扩展源远程离线包同步在蜂窝网络下要求手动二次确认（`409 CELLULAR_CONFIRM_REQUIRED`）并跳过定时更新。两种模式均校验 `SHA256SUMS` 后交由 `PackageInstaller` 安装。
- **纯 Go 服务端与可迁移数据目录**。桌面和服务端构建使用 `CGO_ENABLED=0`，包括 `modernc.org/sqlite`、`klauspost/compress/zstd` 和 `nwaples/rardecode`，Windows 支持系统托盘（`-H=windowsgui`）。未显式传 `--data-dir` / `FK115_DATA_DIR` 时，Windows 优先使用可写的 `<exeDir>\data`（已有 C 盘旧库时自动无损沿用，无写权限或临时构建路径时回退 `%LOCALAPPDATA%\fake-komga-115\data`），Linux/macOS 保持 `./data`，Docker 固定 `/data`。全仓 SQLite `file:` URI 统一转义 `#`/`%`/`?`，网页离线元数据上传暂存统一落在 `<DataDir>/extmeta/tmp`，缓存淘汰（`cache_entries`）、Kobo 上传（`kobo_uploads`）与扩展源 Sidecar 预览均按当前 `DataDir` 相对解析，支持整目录跨盘或跨容器无损搬家。
- **官方 Android 客户端（远端连接 / 本机内嵌服务两种架构）**。首次启动提供三选一引导（电纸书模式远程 / 阅读器模式远程 / 服务器 + 阅读器模式本机内嵌服务），壳层前置检测缺失或异常的 Android System WebView 并提供原生兜底（重试、设置、远端模式系统浏览器打开），注入桥接采用严格 ES5。远端连接无需本机 Go 服务或前台通知；本机模式通过 `gomobile bind` 内嵌 `internal/app.App`，支持 SAF 随机读取和可选 `0.0.0.0:<端口>` 局域网监听。客户端内置 Mihon 经典浅/深色 30-token 主题与电纸书纯黑白无动画模式（硬件反射 EPD 全刷 + `250ms` 白黑双闪回退、零滚动分页设置与步进控件、点击式页码步进与数字跳页弹窗、实体键翻页、条漫 `85%` 步进），通过 Komga 接口按账号同步进度，并将常规与电纸书阅读器设置分别隔离保存于 `android.reader.*` 与 `android.reader.eink.*` 命名空间。[Android 使用说明](ANDROID.md)
