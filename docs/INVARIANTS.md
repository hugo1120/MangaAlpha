# Architecture Invariants & Hidden Assumptions Ledger

本文档登记 MangaAlpha 跨层最易因局部优化或需求演进而被无意破坏的架构不变量与隐藏假设。修改任意子系统前须先检索对应故障域；若引入新契约，须在同一提交补充卡片与自动化门禁单测。

---

## 1. 书架缓存与 `shelf_revision` 边界

### 1.1 只读 GET 端点严禁递增 `shelf_revision.catalog`
- **隐藏假设**：书架浏览、详情加载、缩略图拉取、页图读取及 Kobo 同步清单均属只读热路径，内部懒写回（如公开 Bangumi 封面落盘、缓存访问时间记录、Kobo 同步点提交）不会触发 `shelf_revision.catalog` 递增。
- **易冲突改动**：在只读接口中向受触发器监控的 `series_metadata` / `book_metadata` 列做回填写入，或在冷封面拉取时顺带 `UPDATE series_metadata SET bgm_cover_path=...` / `updated_at=...`。
- **破坏后果**：高并发浏览书架或滚动加载冷封面时反复清空进程内 `groupedShelfCache` 与 `shelf_cache` 并触发后台 `WarmShelf` 雪崩，导致大库列表延迟飙升。
- **守卫单测**：`TestInvariantReadOnlyEndpointsNeverBumpShelfCatalog`（`internal/httpserver/invariants_gate_test.go`）、`TestPublicBangumiCoverSkipsDBWriteSharesFlightAndUsesPublicFetcher`（`internal/thumbnail/pillar1_test.go`）。

### 1.2 元数据触发器列白名单严禁混入内部缓存路径或纯详情字段
- **隐藏假设**：`shelfSeriesMetadataColumns` 与 `shelfBookMetadataColumns`（`internal/database/shelf_cache.go`）仅包含实际影响书架卡片排序、筛选、分组或 NSFW 可见性的列，排除 `bgm_cover_path`、`ext_cover_path`、纯详情简介等内部/详情列。
- **易冲突改动**：为了图省事将元数据触发器改为整行无条件触发，或把本地缓存路径字段加进 `shelfSeriesMetadataColumns` / `shelfBookMetadataColumns`。
- **破坏后果**：后台封面下载或详情补齐持续撞击 `shelf_revision.catalog`，使书架缓存命中率归零。
- **守卫单测**：`TestShelfRevisionNarrowedTriggers`（`internal/database/shelf_cache_test.go`）。

### 1.3 单用户可见性与隐藏库隔离必须走 `VisibilityCacheKey`
- **隐藏假设**：单用户切换 `show_nsfw`、书库白名单或管理员隐藏书库后，缓存分区由 `Store.VisibilityCacheKey(ctx)` 隔离，不需要通过修改全局 `shelf_revision` 让其他用户的热缓存陪葬。
- **易冲突改动**：重新添加 `users.show_nsfw` 更新递增 `shelf_revision` 的触发器，或在缓存键中省略 `VisibilityCacheKey`。
- **破坏后果**：普通用户切一次 NSFW 视图就震荡全服书架缓存；若省略 `VisibilityCacheKey` 则会导致跨账号 NSFW 或未授权书库内容串读。
- **守卫单测**：`TestUserShowNSFWShelfRevisionMigration`、`TestGroupedShelfVisibilityAndSingleLibraryCounts`（`internal/database/shelf_cache_test.go`）。

### 1.4 触发器演进须全句比对 `sqlite_master` 自动修复
- **隐藏假设**：`createShelfRevisions` 通过比对 `sqlite_master.sql` 的完整 SQL 文本判定触发器漂移并自动 `DROP + CREATE`，同时 `loadShelfCached` 必须防范空洞取消引发的丢弃雪崩。
- **易冲突改动**：仅用 `CREATE TRIGGER IF NOT EXISTS` 修改既有触发器定义而不做 SQL 全句比对与重建。
- **破坏后果**：存量旧库原地升级后继续执行旧版宽触发器，新版本缓存收敛优化在老用户环境中静默失效。
- **守卫单测**：`TestCreateShelfRevisionsRepairsDriftedTriggers`、`TestLoadShelfCachedNoDiscardSnowballAndCancel`（`internal/database/shelf_cache_test.go`）。

---

## 2. SQLite 事务锁与物理页布局

### 2.1 主库写事务统一经 `WithTx` / `beginTx` 保证失败必同连接 `ROLLBACK`
- **隐藏假设**：`modernc.org/sqlite` 在 `tx.Commit()` 因 `SQLITE_BUSY` 或取消失败后，`database/sql` 已将 `*sql.Tx` 标为关闭但底层连接可能仍挂着活跃事务；必须通过固定 `*sql.Conn` 的 `WithTx` / `beginTx` 在 `Commit` 失败时显式执行 `ROLLBACK`（失败则标 `driver.ErrBadConn` 丢弃）。
- **易冲突改动**：在 `internal/database` 中直接调用 `s.db.BeginTx`，或在外部包生产代码中直调 `.DB().BeginTx(` 绕过 `Store.WithTx`。
- **破坏后果**：脏连接回池后下一次事务抛出 `cannot start a transaction within a transaction`，并长时间持有 WAL 写锁阻塞整个服务。
- **守卫单测**：`TestWithTxRollsBackDirtyCommitOnSingleConn`、`TestBookReadProgressRetriesWALWriterContention`（`internal/database/busy_retry_test.go`）、`TestInvariantSourceChokePoints`（`internal/httpserver/invariants_gate_test.go`）。

### 2.2 读页/流式热路径必须包裹 `WithOptionalCacheWrites` 且禁止同步阻塞写库
- **隐藏假设**：漫画读页（含省流 `lowBandwidthPage` 写页缓存）、Range 缓存命中与下载统计属于读优先热路径，必须包裹 `database.WithOptionalCacheWrites`（带短超时限流降级）；`cache.GetFresh` 的 `last_access_at` 仅入队异步节流合并落盘（且在 `App.Close()` 中经 `cache.Close()` 排空），`RecordBookDownload` 在写锁冲突时通过启动 worker 的 `enqueueDownloadStat` 退回增量且遇非 `BUSY` 错误时保留旧队列累计值。
- **易冲突改动**：在 `cache.GetFresh` 中同步执行 `UPDATE cache_entries SET last_access_at=...`，在 `lowBandwidthPage` 无超时直调 `s.cache.Put`，或移除读页路由的 `WithOptionalCacheWrites` 包装。
- **破坏后果**：后台扫库/刮削/联合刷新持写锁期间，前台读者翻页全部卡死在 `SQLITE_BUSY` 甚至超时失败。
- **守卫单测**：`TestGetFreshNonBlockingUnderSQLiteLockAndThrottledFlush`（`internal/cache/cache_test.go`）、`TestRecordBookDownloadOptionalCoalescingUnderWriteLock`、`TestRecordBookDownloadNonOptionalRequeueStartsWorkerAndPreservesQueuedOnNonBusyError`（`internal/database/busy_retry_test.go`）、`TestW2AOptionalCacheWritesUnderSQLiteLock`、`TestW2ALowBandwidthPageDegradesCacheWriteUnderSQLiteLock`（`internal/httpserver/v40_w2a_test.go`）。

### 2.3 `zip_indexes` 统计与列表查询必须走 `idx_zip_indexes_summary` 覆盖索引
- **隐藏假设**：`zip_indexes.index_json` 单行可达数万字节并落入 SQLite 溢出页；一切不需要 `index_json` 正文的查询（页数、版本检查、构建耗时、联合库同步校验）均通过 `INDEXED BY idx_zip_indexes_summary` 走窄覆盖索引。
- **易冲突改动**：在列表/详情/联合同步 SQL 中去掉 `INDEXED BY idx_zip_indexes_summary` 或顺手多 `SELECT` 一个不在索引里的列（如 `index_json`）。
- **破坏后果**：大库单册页表查询回表扫描数百 MB 溢出页，导致冷盘/低 IOPS NAS 上书架与详情页耗时从毫秒退化至数秒。
- **守卫单测**：`TestPerfZipIndexesOverflowNoScan`、`TestPerfQueryPlans`（`internal/database/perf_query_plan_gate_test.go`）。

### 2.4 联合库配置变更须短事务先提交再走 `tx == nil` 分块增量刷新
- **隐藏假设**：联合库编辑与层配置更新必须先在短事务内提交元数据，再在 `tx == nil` 下按批分块执行增量物化刷新；仅修改书库名称时不触发全量重算。
- **易冲突改动**：把大规模联合库全量物化塞进配置修改的单个长事务内，或在纯改名分支无条件触发 `RefreshUnionLibrary`。
- **破坏后果**：数十万册联合库编辑期间长期独占 SQLite 写锁，拖垮全局阅读进度保存、登录与扫库。
- **守卫单测**：`TestUnionLargeIncrementalRefreshMatchesSingleTransaction`、`TestUpdateUnionLibraryRenameOnlySkipsRefresh`（`internal/database/union_test.go`）。

### 2.5 启动期单连接迁移 `PRAGMA cache_size` 隔离恢复、防嵌套借连接死锁与异步缩略图 `cleanupOrphans` TOCTOU 防护
- **隐藏假设**：数据库初始化期的大规模迁移在固定单连接（`SetMaxOpenConns(1)`）上临时调大 `PRAGMA cache_size` 加速，完成后必须在放开连接池前将该连接及全池恢复至默认 `defaultSQLiteCacheSizeKB`，防止常规连接长期持有大页缓存；同时在单连接迁移阶段**严禁**在已持有 `db.Conn` 或未关闭 `*sql.Rows` 时嵌套调用 `db.*` / `beginDBTx`（须先完整读取并关闭 `*sql.Rows` 或复用当前连接/事务）。缩略图服务后台异步执行 `cleanupOrphans` 时跳过 `.` 前缀在途临时文件及未满 `orphanMinAge` 的新文件，并与原子写回路径互斥协作避免删掉并发写入中的新封面。
- **易冲突改动**：在连接池全局 DSN 固化大 `cache_size` 或迁移后忘记恢复原连接 `PRAGMA cache_size`；在 `SetMaxOpenConns(1)` 迁移期间持有 `db.Conn` 或未关闭 `*sql.Rows` 时嵌套发起 `db.Query`/`db.Exec`/`beginDBTx`；或在 `cleanupOrphans` 中无年龄门槛/无临时文件豁免地全量清扫缩略图目录。
- **破坏后果**：低内存 NAS/Android 设备池内连接常驻数百 MB SQLite 页缓存触发 OOM；老库升级迁移在启动期因单连接池耗尽直接死锁卡死；并发生成封面期间刚落盘或原子重命名前的临时缩略图被异步清理误删引发裂图或 `-race` 竞态。
- **守卫单测**：`TestOpenSingleConnMigrationCacheSizePoolRestored`（`internal/database/migrations_test.go`）、`TestV30LegacyUpgradePreservesAllAdminData`（`internal/database/v30_multiuser_test.go`）、`TestAsyncCleanupOrphansTOCTOUConcurrency`、`TestMigrateLegacyBangumiCoversConcurrentReadAndAtomicity`（`internal/thumbnail/pillar1_test.go`）。

---

## 3. HTTP 缓存键规范化与连接池预算

### 3.1 封面 URL 必须经唯一入口规范构造且禁止 `_r=` 污染缓存键
- **隐藏假设**：网页 SPA 所有封面统一通过 `coverThumbURL(type, id, ver)` 生成 `?u=<uid>&v=<ver>&defer=1`（覆盖 `series|books|collections|readlists`，电纸书壳经 `coverFrame` 生成 `?defer=1&placeholder=0&u=...&v=...`），服务端对合规 URL 返回 `24h` 私有强缓存 + `ETag`；SPA 与电纸书冷封面重试均以干净 URL 探测且绝不追加 `_r=` 随机数。
- **易冲突改动**：在组件模板手拼裸 `/api/v1/(series|books|collections|readlists)/.../thumbnail`，在 SPA `handleCoverEvent` 漏掉 `collections|readlists`，或在图片 `onerror` 中通过 `searchParams.set('_r', ...)` / `&_r=` 破缓存。
- **破坏后果**：绕过用户作用域与 `defer=1` 预热协议，冷预热 `503` 不重试导致裂图，或导致浏览器缓存键分裂、每轮重试永久击穿缓存并产生重复流量。
- **守卫单测**：`scripts/invariants-gate.test.cjs`、`scripts/v40-w2b-ui.test.cjs`、`scripts/eink-ui.test.cjs`、`TestW2ACoverCache24HAndUnifiedWriteKomgaCover`（`internal/httpserver/v40_w2a_test.go`）。

### 3.2 阅读器页图省流必须显式携带 `low_bw=1` 隔离缓存键
- **隐藏假设**：正文页图在 `?u=<uid>` 匹配时启用 `max-age=3600` 浏览器私有缓存，因此省流请求必须显式携带 `low_bw=1` 使原图与压缩图拥有独立缓存键；在设置中关闭省流须立刻清除会话临时省流并切回无 `low_bw=1` URL。
- **易冲突改动**：仅靠服务端账户态隐式返回压缩图而不在阅读器 URL 体现 `low_bw=1`，或裁白边分支直接使用未经过 `useReaderPageURL` 的原始 URL。
- **破坏后果**：用户关闭省流后浏览器继续命中 1 小时有损缓存，或移动端开启自动裁白边时绕过省流直接拉取原图。
- **守卫单测**：`web/reader/progress.e2e.py`（`mobile_autocrop_singleflight_and_low_bw_cache_isolation`、`mobile_temp_low_bw_and_settings_clear`）、`scripts/low-bandwidth-ui.test.cjs`。

### 3.3 HTTP/1.1 同源 6 连接下冷封面须满载快返 `503` 与前端有界重试
- **隐藏假设**：服务端 Bangumi 冷封面并发槽（`bgmSlotPool`）满载排队或超时时，对 `defer=1` 请求快速返回 `503`（含 `Retry-After` 与 `X-FK115-Cover-Status: warming`），前端 `90-cover-loader-and-init.js`（`fetch` + `AbortController`）与电纸书壳 `eink.js`（ES5 `XMLHttpRequest`）均以最多 4 并发的干净 URL 队列按退避重试并在路由/翻页/离开时取消。
- **易冲突改动**：把冷封面 `defer=1` 改为阻塞等待至全部完成，或在前端用无界 `new Image()` 并发重试冷封面。
- **破坏后果**：浏览器 HTTP/1.1 同源 6 连接上限被几十张冷封面彻底占满，导致正文接口、跳转与阅读器加载全部队头阻塞。
- **守卫单测**：`TestBgmSlotPoolFastWarmingLIFOAndCancelQueued`（`internal/thumbnail/pillar1_test.go`）、`scripts/v40-w2b-ui.test.cjs`、`scripts/eink-ui.test.cjs`。

### 3.4 出站高频 Transport 复用、Happy Eyeballs 与令牌/直链单飞冷却
- **隐藏假设**：115、WebDAV、Bangumi、外部封面与 `extmeta` 高频出站 `http.Transport` 均按配置池化复用且 `MaxIdleConnsPerHost >= 16`；安全直连拨号（`internal/extmeta/ssrf.go`）启用 Happy Eyeballs 应对 IPv6 黑洞，且每个已启动拨号分组严格向结果通道发送一次并由统一排空辅助函数在胜出或取消时关闭所有落败连接；Bangumi OAuth 刷新与 115 `downurl` 获取均走 `singleflight` 并具备失败冷却期。
- **易冲突改动**：每次请求临时 `new http.Client{}` 泄漏连接池，移除并发拨号回退或排空逻辑，或取消 OAuth / `downurl` 单飞与失败冷却。
- **破坏后果**：高并发翻页与补封面时出现端口/TLS 握手风暴、双栈网络卡死 20 秒、取消或双组竞态时泄漏协程与连接 FD，或失效凭据在数秒内触发上游风控封禁。
- **守卫单测**：`TestSafeHTTPClientTransportPoolDefaults`、`TestSafeDialHappyEyeballsBlackholeIPv6FallsBackToIPv4`、`TestDialHappyEyeballsNoGoroutineOrConnLeakOnRaceAndCancel`（`internal/extmeta/pillar2_test.go`）、`TestShared115RangeTransportPoolDefaults`、`TestRemoteReader115DownURLSingleflightReuseNegCacheAndDrain`（`internal/archive/pillar3_test.go`）、`TestBangumiOAuthRefreshFailureCooldownAndPerUserIsolation`（`internal/bangumi/tracker_oauth_test.go`）、`TestManagerEphemeralTestConnectionDoesNotLeakClientsAndUsesExpandedPool`（`internal/webdav/client_test.go`）、`TestPublicBangumiCoverFetcherSharesLiveClientTransportPool`（`internal/app/public_cover_test.go`）。

### 3.5 在线监听端口热切换禁止封死全局 SSE Hub、与 `Shutdown` 互斥且 `RuntimeInfo` 并发安全
- **隐藏假设**：`POST /admin/api/system/port` 热切换 HTTP 监听器时先试绑新端口并持久化，再优雅关闭旧 `http.Server`；切换过程**严禁调用 `sse.DisconnectAll()`**（否则永久关闭全局 SSE Hub 令新端口无法接收实时事件），整个切换过程必须与 `App.Shutdown()` 共享互斥锁以防监听 FD 泄漏，且 `Server.RuntimeInfo()` 必须线程安全可读。受 `--port`/`FK115_PORT`/Docker/Android 托管的部署模式必须拒绝热切换。
- **易冲突改动**：复用 `Shutdown` 路径直接调用 `sse.DisconnectAll()`，跳过 `Shutdown` 互斥锁，或在 `httpserver` 读写 `RuntimeInfo` 字段时不加同步保护。
- **破坏后果**：热切新端口后所有新旧 SSE 客户端永久断联；热切换与退出并发竞态时残留监听端口或触发 `-race` 数据竞争；托管模式误改监听端口导致容器或外部映射失联。
- **守卫单测**：`TestPortHotSwapSuccessSSEAndPersistence`、`TestPortHotSwapPortInUseAndInvalidPort`、`TestPortHotSwapManagedLocking`、`TestPortHotSwapConcurrentWithShutdownNoListenerLeak`（`internal/app/port_hotswap_test.go`）。

---

## 4. 联合库（OverlayFS）状态一致性

### 4.1 联合库刷新必须同步继承稀疏绑定与封面候选并严守作用域隔离
- **隐藏假设**：物理源的 `series_metadata_bindings` 与 `series_cover_candidates` / `book_cover_candidates` 在联合刷新时按优先级同步至联合系列/单册；封面读取回退成员源候选时同样校验 `UserScope` 与 NSFW 规则。
- **易冲突改动**：仅同步 `series_metadata` 主表而漏掉稀疏绑定表或封面候选表，或在封面回退查询中直接跳过 NSFW 标记过滤。
- **破坏后果**：多源刮削后的联合库丢失非默认源绑定/封面，或未开启 NSFW 的账号看到受限成员源封面。
- **守卫单测**：`TestUnionInheritsBindingsCoversZipVersionProgressTombstonesAndVolumeNSFW`（`internal/database/union_test.go`）、`TestUnionSeriesCoverCandidateFallbackRespectsScopeAndNSFW`（`internal/thumbnail/pillar1_test.go`）。

### 4.2 `syncUnionZipIndexesTx` 必须生成匹配联合书字段的 `BookVersion`
- **隐藏假设**：归档索引缓存键按 `BookVersion(book)`（基于目标书的 `Size`、`ModifiedAt`、`RemoteID` 等字段）校验；`syncUnionZipIndexesTx` 继承物理源索引时，必须用**联合书自身字段**计算目标 `version`，并在获胜物理源切换时失效旧索引。
- **易冲突改动**：直接原样拷贝物理书的 `zip_indexes.version` 字符串写入联合书行，或切换上层覆盖源后未清理旧联合索引。
- **破坏后果**：联合书每次打开都因 `BookVersion` 不匹配击穿缓存重复建索引，或上层替换文件后继续展示下层旧页表。
- **守卫单测**：`TestUnionInheritsBindingsCoversZipVersionProgressTombstonesAndVolumeNSFW`、`TestUnionRefreshDiffZeroMutationAndWinningSourceZipInvalidation`、`TestUnionZipIndexInheritSameSizeOnly`（`internal/database/union_test.go`）。

### 4.3 联合库进度合并以较新 `updated_at` 为准且受重置墓碑原子约束
- **隐藏假设**：联合书与底层物理副本双向合并阅读进度时，以较新的 `updated_at` 获胜；不仅在分块快照读取阶段过滤，而且在 `writeUnionReadProgressTx` / `writeUnionPageProgressTx` 写入事务内以 `WHERE NOT EXISTS` 原子校验 `book_read_progress_tombstones`，防止并发重置后的旧进度复活。
- **易冲突改动**：刷新合并时盲目取最大页码、用 `INSERT OR IGNORE` 忽略时间戳，或在分块写入事务中省略原子墓碑守卫。
- **破坏后果**：用户在联合库重置未读或跨设备回退页码后，下次或并发中的联合刷新会把已重置的旧进度覆写复活。
- **守卫单测**：`TestUnionInheritsBindingsCoversZipVersionProgressTombstonesAndVolumeNSFW`、`TestUnionChunkedProgressInheritAtomicTombstoneGuard`、`TestUnionLibraryOverlayInheritanceWritebackAndDissolve`（`internal/database/union_test.go`）。

---

## 5. 零隐式拆包与归档容错语义

### 5.1 扫库、刮削、浏览、Kobo `library/sync` 与 `HEAD /download` 严禁拆包或转码
- **隐藏假设**：Kobo 同步清单（`kobo_sync.go`）与 `HEAD /kobo/{token}/v1/books/{id}/download` 只返回已缓存元数据/页映射或按需头信息，`DownloadUrls.Size` 仅通过 `os.Stat` 读取已落盘的本地缓存文件（未缓存时填 `0` 或已知原文件大小），绝不调用 `EnqueueComics` 隐式触发整包 KePub 转码；标准/KOReader OPDS 冷书详情同样不得同步阻塞拆包。
- **易冲突改动**：在 `koboSync` 中自动 `EnqueueComics` 预热整批书单，在构造 `DownloadUrls.Size` 时触发归档转码或远程 `Range` 读取，或在 `HEAD` 探测请求里复用 `GET` 转换逻辑。
- **破坏后果**：用户勾选一个百本收藏夹同步 Kobo 或客户端批量 `HEAD` 时，瞬间打爆 115 / WebDAV 限速并耗尽磁盘与 CPU。
- **守卫单测**：`TestInvariantReadOnlyEndpointsNeverBumpShelfCatalog`、`TestInvariantSourceChokePoints`（`internal/httpserver/invariants_gate_test.go`）、`TestW2AKoboSyncZeroImplicitUnpackAndHeadNoConvert`、`TestW2AOPDSRemoteColdDetailAndBoundedDetachedIndex`（`internal/httpserver/v40_w2a_test.go`）、`TestKoboMetadataFieldsCachedKepubSizeZeroImplicitUnpackAndSecondTimestamps`（`internal/httpserver/kobo_test.go`）。

### 5.2 OPDS `?convert=jpeg` 必须校验 40M 像素上限与并发信号量
- **隐藏假设**：`convertImageToJPEG`（`internal/httpserver/opds.go`）在解码整图前先用 `image.DecodeConfig` 拦截超过 `maxResamplePixels`（`40,000,000` 像素，16-bit PNG 减半）或宽高 `> 65535` 的像素炸弹，并复用 `lowBandwidthWorkers` 限制并发解码，同时将透明 PNG 合成到白底。
- **易冲突改动**：直接 `image.Decode` 全量解码而不做像素预算与信号量限流，或跳过透明通道白底合成。
- **破坏后果**：单张恶意/超大 PNG 即可令低内存设备（如 NAS 容器或 Android 本机服务）OOM 崩溃，透明图转 JPEG 变纯黑。
- **守卫单测**：`TestW2AOPDSConvertJPEGPixelBombAndWhiteBackground`（`internal/httpserver/v40_w2a_test.go`）。

### 5.3 网络/超时/取消错误严禁误判为 `422` 格式错或密码错，取消不写占位图与 `ERROR` 日志
- **隐藏假设**：归档读取通过 `trackingReaderAt` 与 `isTransportOrContextError` 保留底层传输/超时/取消错误，绝不包装成 `ErrInvalidZIP`/`ErrInvalidRAR`/`ErrInvalidEPUB` 或 `ErrArchivePasswordInvalid`；当请求 `ctx` 已取消时，缩略图与归档接口直接终止，不写 `200` 占位图也不打 `ERROR` 级别日志。
- **易冲突改动**：在 `archive/zip` / `rardecode` 返回错时直接用 `ErrInvalid*` 或密码错吞掉 `trackingReaderAt.lastErr`，或在缩略图失败兜底中忽略 `r.Context().Err()`。
- **破坏后果**：网络抖动或快速滑页取消请求时，前端误弹窗提示“压缩包损坏/密码错误”、缓存脏占位图，或持续刷爆诊断 `ERROR` 日志。
- **守卫单测**：`TestArchiveTransportAndCancelErrorsPreserved`、`TestIsTransportOrContextErrorRecognizesWebDAVAndRemoteIO`（`internal/archive/pillar3_test.go`）、`TestW2AArchiveErrorCancelAndTimeoutPrecedence`、`TestW2AThumbnailCanceledContextNoPlaceholderNoErrorLog`（`internal/httpserver/v40_w2a_test.go`）、`TestWebDAVCanceledContextSuppressesErrorDiagnostic`（`internal/webdav/client_test.go`）。

### 5.4 Kobo FAT32 短 ID、`v4.0 -> v4.1` 迁移、缩略图 JPEG 规范与 Token 日志脱敏
- **隐藏假设**：
  - 新建与升级后的 Kobo 设备使用 FAT32 安全的无冒号 32 位十六进制短 ID（存入 `kobo_item_aliases` 按需分配，重置设备或全量同步时**严禁清空 `kobo_item_aliases`**），且 `koboLookup` 永久向后兼容旧版 `comic:*` / `upload:*` ID。
  - `v4.0 -> v4.1` 幂等迁移通过标记键一次性将 `kobo_offline_compat_enabled` 升级为默认 `"true"`（保留管理员升级后的显式 `"false"` 选择），并为存量设备保留 `id_format_version = 1`（迁移期零急切全表扫描，按需分配别名并在增量同步遇到旧版游标时平滑降级为墓碑迁移/全量重同步）。
  - `DownloadUrls.Size` 仅 `os.Stat` 已缓存 KePub 文件零隐式拆包；`koboThumbnail` 三分支（缓存封面、按需读取、回退图）必须统一输出合法 JPEG 且走 40M 像素炸弹守卫；HTTP 访问日志对 `/kobo/{token}/*` 路径中的设备令牌实施强制脱敏。
  - `koboBaseURL` 在本地/私网直连补齐监听端口前必须先做反向代理转发头检测，涵盖 `Forwarded`、`X-Forwarded-*`（含 `X-Forwarded-Host`、`X-Forwarded-Port`、`X-Forwarded-Proto`、`X-Forwarded-For`）与 `X-Real-IP`，避免经端口转发反代访问时被误补后端监听端口。
- **易冲突改动**：在设备重置时 `DELETE FROM kobo_item_aliases`、移除 `koboLookup` 对 `comic:/upload:` 的兼容、每次启动无条件重置 `kobo_offline_compat_enabled`、`koboThumbnail` 透传 WebP/PNG 原字节、在 `hasKoboProxyForwardHeaders` 中漏判 `X-Forwarded-For` / `X-Real-IP` 导致反代被误补后端端口，或在中间件日志直接打印原始 `/kobo/{token}` URL。
- **破坏后果**：Kobo 机身 FAT32 分区拒绝含冒号文件名、既有书架丢失阅读进度映射或出现重复条目、非 JPEG 封面在 Kobo 固件显示空白、端口转发反代下生成的 Kobo 同步地址混入不可达后端端口导致同步失败，或日志泄露个人 Kobo 同步凭据。
- **守卫单测**：`TestKoboShortAliasIDsAndLegacyV1ToV2Migration`、`TestKoboSyncDegradesIncompatibleTokensToFullSync`、`TestKoboMetadataFieldsCachedKepubSizeZeroImplicitUnpackAndSecondTimestamps`、`TestKoboThumbnailAllBranchesOutputJPEG`、`TestKoboBaseURLPortRestorationAndProxySafety`（`internal/httpserver/kobo_test.go`）、`TestKoboV41MigrationOfflineCompatDefaultOnOnce`、`TestKoboV41MigrationDeviceFormatVersionAndAliases`（`internal/database/kobo_v41_migration_test.go`）、`TestRequestLoggerRedactsKoboToken`（`internal/httpserver/access_log_test.go`）、`TestW2AKoboSyncZeroImplicitUnpackAndHeadNoConvert`（`internal/httpserver/v40_w2a_test.go`）。

---

## 6. 前端模块化、阅读器与 Android 桥接契约

### 6.1 模块化 `static/ui/src/*.js` 双层行数契约与前端 ES 兼容禁令
- **隐藏假设**：书架与管理后台 SPA 拆分为按字典序拼接的 6~8 个 `internal/httpserver/static/ui/src/*.js` 模块（服务端仅在 `src/` 缺失时保留旧回退逻辑），实行双层行数契约——架构硬上限单文件 `<= 3500` 行，模块均衡门禁单文件严格保持 `1200..3000` 行，且仓库内不允许重新提交单体 `static/ui/app.js`。此外，SPA（`static/ui/src/*.js`）与电纸书壳（`static/eink/eink.js`）源码**严禁直接调用未降级的 `Object.hasOwn`、`Object.groupBy` 与 `AbortSignal.any`**，确保老旧浏览器、电纸书与 Android WebView 零运行时崩溃。
- **易冲突改动**：把新页面/设置项无节制堆进单个已接近 3000 行的模块（如 `50-*`）突破均衡门禁或 `3500` 行硬上限，直接生成并提交 `internal/httpserver/static/ui/app.js`，或在 SPA / `/eink` 中随手使用 `Object.hasOwn` / `Object.groupBy` / `AbortSignal.any`。
- **破坏后果**：恢复巨型单体文件导致审查困难、上下文退化与打包一致性漂移；在 Chromium 115 / 旧版 Safari / 墨水屏 WebView 上触发 `TypeError` 白屏。
- **守卫单测**：`TestInvariantSourceChokePoints`（`internal/httpserver/invariants_gate_test.go`）、`scripts/ui-bundle.cjs --check`、`scripts/v40-w2b-ui.test.cjs`、`scripts/invariants-gate.test.cjs`。

### 6.2 后台轮询必须统一绑定 `routeSeq` 与 `pollInFlight`
- **隐藏假设**：所有定时轮询（任务进度、更新横幅、Agent 授权、自更新、监听端口热切换跳转探测）均通过 `schedulePoll` / `stopPolling` 统一管理，携带当前 `routeSeq` 与 `pollInFlight` 互斥标记，且只在存在活跃任务与页面前台可见时触发。
- **易冲突改动**：在具体页面直接写裸 `setInterval` / `setTimeout`，或在 `visibilitychange` 回调里不检查 `pollInFlight` 与 `routeSeq` 直接发请求。
- **破坏后果**：快速切换路由或息屏亮屏后产生僵尸轮询、并发请求叠加，旧路由响应晚到把新页面状态覆写错乱。
- **守卫单测**：`scripts/v40-w2b-ui.test.cjs`（`P1-C1` 轮询用例）。

### 6.3 阅读器与 Android 同页下载 `singleflight` 复用且裁白边走 `useReaderPageURL`
- **隐藏假设**：网页阅读器 `RequestManager`（`web/reader/host/ImageSingleflight.ts`）与 Android `ReaderPageStore` 对同一页的并发加载/预取复用单次 HTTP 下载（且预取取消不打断正在展示页的请求，`LAZY` 下载任务通过 `invokeOnCompletion` 保证未启动即被取消时也能唤醒等待方不挂起）；移动端裁白边链路必须经 `useReaderPageURL` 解析最终 URL。
- **易冲突改动**：裁白边渲染器直接 `fetch(originalSrc)` 绕过 `useReaderPageURL` 或独立发二次下载，或在 Android `ReaderPageStore` 中按调用方生命周期直接取消共享下载流、遗漏未启动 `LAZY` 任务的完成兜底。
- **破坏后果**：手机端单页出现 2× 重复流量或绕过 `low_bw=1` 省流，快速翻页时预取取消误杀当前可视页加载，或 `evict()`/`close()` 取消未启动 `LAZY` 协程导致 `await()` 永久挂起。
- **守卫单测**：`web/reader/progress.e2e.py`（`mobile_autocrop_singleflight_and_low_bw_cache_isolation`）、`ReaderPageStoreHttpDeduplicationTest`、`ReaderPageStoreTest`（`android/app/src/test/.../`）。

### 6.4 Android `WebResourceResponse` 严禁传入 `300..399` 状态码且条件缓存严守账号与 `no-store` 隔离
- **隐藏假设**：Android `WebViewClient.shouldInterceptRequest` 构造的 `WebResourceResponse` 若直接传入 `304` 会触发 Chromium 异常/白屏；本机或非版本化资源由 `OriginWebRequests` 持内存条件缓存发送 `If-None-Match` 并将服务端 `304` 透明还原为完整 `200` 响应；凡本地 owner 变更或共享 owner 版本号变化（含 `syncRemoteCacheOwner()` 先行触发）均无条件清空 `revalidationCache`，且收到 `200 no-store` 或无校验头响应时主动驱逐旧条目。
- **易冲突改动**：直接把 OkHttp 的 `304 Not Modified` 状态码与空响应体透传给 `WebResourceResponse`，或忽略 `sharedOwnerVersion` 变化与 `no-store` 旧条目驱逐。
- **破坏后果**：Android 壳内书架页面、CSS/JS 或封面在刷新/重验证后白屏或裂图，或跨号重登/降级占位响应后继续复发旧校验头。
- **守卫单测**：`OriginWebRequestsTest`（`android/app/src/test/.../shell/OriginWebRequestsTest.java`）。

### 6.5 `NativeReaderActivity` 保留 `uiMode|smallestScreenSize` 且离线进度按 `(origin, userId)` 隔离与单飞重放
- **隐藏假设**：`AndroidManifest.xml` 中 `NativeReaderActivity` 声明 `android:configChanges` 必须包含 `uiMode` 与 `smallestScreenSize`，避免系统暗亮切换或分屏销毁重建 Activity 丢失页流；离线阅读进度在 `ReaderProgress` 中按 `(origin, userId)` 独立持久化队列并带单调序号头，且 `ReaderProgressReplayer.replayIfPending` 按 `(originKey, userId)` 合并在途重放任务。
- **易冲突改动**：删减 `configChanges` 中的 `uiMode` / `smallestScreenSize`，把离线进度队列存成全局单 key，或移除在途重放合并导致 `onResume`/`onPageFinished`/`NetworkCallback` 并发重放。
- **破坏后果**：切换系统夜间模式或折叠屏展开时阅读器闪退重开；切号或切服务器后串写进度；或并发重复发送同一批 `PATCH` 与 `mangaalpha:reader-return` 事件。
- **守卫单测**：`NativeReaderLifecycleTest`、`ReaderProgressTest`（`android/app/src/test/.../`）。

### 6.6 `reader-return.js` 在新版 SPA 注册原生钩子时必须自动让位
- **隐藏假设**：新版网页 SPA 在 `90-cover-loader-and-init.js` 注册 `window.__mangaalphaOnReaderReturn` 接管从阅读器返回时的静默进度与在读区刷新；Android 注入脚本 `reader-return.js` 启动及刷新前检测该钩子存在即立即让位（仅服务未升级的旧服务端）。
- **易冲突改动**：重命名或删除 `window.__mangaalphaOnReaderReturn`，或移除 `reader-return.js` 中的 `hasNativeReaderReturnHandler()` 判断。
- **破坏后果**：从 Android 原生阅读器返回书架首页时，原生脚本与 SPA 同步钩子双跑发两遍请求甚至互相覆盖 DOM。
- **守卫单测**：`ReaderReturnScriptTest`（`android/app/src/test/.../ReaderReturnScriptTest.java`）、`scripts/invariants-gate.test.cjs`。

### 6.7 漫画滤镜烘焙缓存键、单 WebGL2 上下文、移动兼容与省流缓存失效
- **隐藏假设**：
  - 页图滤镜烘焙结果的浏览器缓存键严格为 `(inputSrc, filterSignature, targetWidth, targetHeight)`；`filterSignature` 只包含会改变像素的 `mangaFilter` 子模块与基础 CSS（`brightness/contrast/saturate/hue/sepia/grayscale/invert`）**启用值**，`rgba` 仅是 DOM 覆盖层，必须排除，禁用中的子模块也不得进入签名。LRU 上限为 `120`，淘汰/清空时必须释放未被 pin 的 `URL.revokeObjectURL`（pinned 项延迟到 `unpinUrl` 归零且不再缓存）。
  - 进程内只允许存在一个离屏 WebGL2 上下文（`web/reader/host/WebGLFilterRenderer.ts`），所有烘焙请求进入串行优先级队列；超过 `MAX_TEXTURE_SIZE` 安全上限（`min(max, 2048)`）时按目标空间分块，源侧保留 `16px` 重叠 + 插值核支撑后精确裁回，禁止出现拼缝；启用 USM 锐化时目标侧重叠必须至少为 `sharpenRadius + 1`（半径可达 6px），否则跨 tile 卷积边缘会丢失。临时 2D Canvas 释放必须通过 `releaseCanvas` 将宽高归零并及时解除引用；WebGL2 `contextLost` 最多允许 **6 次** 瞬态恢复重试后再永久降级到 Canvas2D，避免浏览器短暂回收上下文导致整场阅读永久失去 GPU 加速；Canvas2D 降级必须实现与 GPU 同 sigma 的可分离高斯去网、**1D 可分离 USM（`applyCpuUnsharpMask`，响应 `AbortSignal`）** 与按 alpha 加权的透明边缘保护。GLSL 空间卷积（缩放、去网、锐化）统一使用预乘 alpha 采样并安全反预乘，不透明像素必须与旧实现逐通道一致；WebP 编码质量固定 `0.96`。
  - 取图必须复用 `requestManager.requestImage`（`ImageSingleflight`），最终 URL 必须经 `useReaderPageURL`；`blob:`/`data:` 源仅允许本地 `Image` 解码，严禁绕过省流与 `?u=<userId>` 缓存隔离。`KomgaHostBridge.subscribeLowBandwidthInvalidation` 触发时必须同时清空全部烘焙缓存并中止在途烘焙。
  - 烘焙目标尺寸一律受 `MAX_TARGET_DIMENSION = 8192` 与 `MAX_TARGET_PIXELS = 32_000_000` 约束，DPR 上限提升至 **`3.0`** 并保持精确整数纵横比（防止 3x 旗舰手机二次缩放发虚）：即使 `antiMoire.enabled === false` 也先以 `sourceWidth × sourceHeight` 为起点再套用维度/像素上限（防止 1200×60000 长条仅开色阶时 OOM）。CSS 布局严格对齐上游 `getReaderImageStyling` / `shouldApplyReaderWidth`：`readerWidth` 仅在 `enabled && (WIDTH || SCREEN)` 时生效且不被 `shouldStretchPage` 覆盖，双页槽位宽度减半，纵向连续模式同样遵守 `WIDTH/HEIGHT/SCREEN/ORIGINAL`。`!shouldStretchPage` 或 `dotKeep` 时目标尺寸经 `roundTo8` 后必须再次夹紧到 `sourceWidth/sourceHeight` 以内（源小于 8px 时保留 `max(1, source)`）。
  - 烘焙 blob URL 使用 `pinnedUrls` 引用计数：当前 `<img>` 正在展示的 `blob:` 计入 pin，LRU 淘汰必须跳过 pinned 项；`clearReaderImageFilterCache`（省流切换）只标记逐出，待组件切换 `src` 并 `unpinUrl` 归零后才 `URL.revokeObjectURL`，避免长条漫滚动时吊销屏幕内图像。首次烘焙未就绪或失败期间必须保留基础 CSS `brightness/contrast/saturate/hue/sepia/grayscale/invert`，仅当 `bakedSrc` 真实存在时才关闭 CSS filter；失败路径最多短退避重试 2 次。翻页切换新图时以 **`0ms`** 立即进入烘焙（同页拖动滑块保留 `75ms` 防抖）；双指缩放 **`>= 1.15`** 且处于无变色滤镜阶段时自动回切高分辨率原图并避免重复视口触发。
  - 色彩公式必须与 NeeView `HsvEffect.fx` / `ColorSelectEffect.fx` 在 GPU 与 CPU 两端逐通道一致：HSV 正向调节为 `hsv.y + (1-hsv.y)*saturation*hsv.y` 与 `hsv.z + (1-hsv.z)*value*hsv.z`（负值仍 `hsv*(1+s)`）；`colorSelect.curve` 持久化为 `1..20`（默认 10）表示 `0.01..0.20`，两端必须除以 `100.0`；GLSL 的色相旋转必须按 CPU 行向量做 `dot(c, row)`，禁止直接以行主序填充 `mat3`（那会变成 `M^T`）。
  - `customFilter`（含 `mangaFilter`）已迁入 `IReaderSettingsManga` 的按系列作用域：窗口快速开关与滤镜面板默认写当前系列，只有显式「设为全局默认」才写全局元数据，「恢复跟随全局」删除系列键后回落到全局默认；全局设置页只是默认值编辑器，不得把系列改动隐式提升为全局。
  - 网页阅读器兼容契约：`web/reader/host/reader-compat-polyfill.js` 必须保持严格 **`< 1.8 KB`**，由 `apply-host.py` 同步内联至 `index.html` `<head>` 先于任何 ES 模块执行，所有挂载到原型/构造函数上的 ES2023/ES2024 垫片均须不可枚举（零 `for..in` 污染，不注入 `Map.groupBy`）；Vite 构建目标固定为 `['es2022', 'chrome95', 'safari15.4']`，且 `KomgaHostBridge.ts` 禁止直调 `Object.hasOwn`。
- **易冲突改动**：把 `rgba` 或未启用参数放入缓存键导致无意义重烘焙/命中错误缓存；为每页/每次渲染新建 WebGL 上下文；分块渲染不做重叠裁切；遗漏 `releaseCanvas` 归零、将 `contextLost` 重试改回 1~2 次或退回 O(r²) 2D USM；把翻页烘焙纳入滑块防抖或在双指放大后仍展示低分辨率去网图；滤镜取图直接 `fetch(originalSrc)` 绕过 `useReaderPageURL`/`ImageSingleflight`；省流切换后只换 URL 而不清缓存与在途请求；在仍有 `<img>` 展示时直接 `revokeObjectURL`；将阅读器兼容垫片移出 `<head>`、突破 `1.8 KB` 或使用可枚举赋值污染原型。
- **破坏后果**：拖动滑块产生缓存风暴或显示旧滤镜像素；GPU 上下文耗尽或被短暂回收后永久回退 CPU；3x 旗舰屏二次缩放发虚或双指放大糊图；临时 Canvas 堆积 OOM；分块接缝出现亮线/错位；翻页卡顿或双倍流量、`low_bw=1` 后仍显示高流量旧图；长条漫滚动时当前页 blob 被吊销成裂图；旧版 Chromium 115 / WebView 启动即白屏。
- **守卫单测**：`scripts/reader-filter.test.cjs`（Level 公式、`sanitizeMangaFilter` 边界、`hasActiveAdvancedFilter` 快路径、签名稳定性、预设合法性、`computeTargetFilterSize` 全模式矩阵与 3x DPR/8192/32M 预算、HSV/ColorSelect/色相矩阵对拍、GLSL 预乘与锐化 overlap 静态门禁、0ms 翻页 vs 75ms 滑块防抖、双指缩放 `>= 1.15` 原图回切、`releaseCanvas` 归零、WebGL2 `contextLost` 6 次自愈、1D 可分离 USM 与 `AbortSignal`、`< 1.8 KB` 内联 `<head>` Polyfill 与无 `for..in` 污染校验）、`scripts/invariants-gate.test.cjs`（静态校验 `ReaderImageFilterService.ts` 复用 `requestManager.requestImage` 与 `subscribeLowBandwidthInvalidation`，禁止绕过页图 URL 的裸 `fetch('/api/v1/books/`，以及禁止 SPA/`eink.js` 直调未降级 ES2022+ 静态 API）、`web/reader/progress.e2e.py`（`manga_filters_moire_levels_and_per_series_scope`）。

### 6.8 Android Shizuku 外部更新安装器、掌阅水波纹加固与墨水屏硬件探测三端契约
- **隐藏假设**：
  - **Shizuku / 第三方外部更新安装器**：`android/app/src/main/res/xml/file_paths.xml` 必须保留 `<cache-path name="updates" path="updates/" />` 供 `FileProvider` 授权 `ACTION_VIEW` + `ClipData` + `FLAG_GRANT_READ_URI_PERMISSION`；最近移交给外部安装器的活跃 APK 路径与时间戳经 `UpdateInstaller` 持久化在 6 小时安全窗口内，启动与下载前仅清理早于 6 小时的陈旧无关 `.apk` 且**严禁提前删除活跃安装 APK 或同名已校验 APK**（保护外部安装器异步读取与 Go 端 `downloadVerifiedUpdate` / `GitHubApkUpdater` SHA-256 零重下复用）；下载完成处于后台（`!activityResumed`）时暂存 `pendingInstallApk` 并在 `onResume()` 自动延后拉起，避免 Android 10+ 拦截后台 `startActivity` 卡死；非系统处理器区分已知专用/Shizuku 安装器（如 `installer`/`shizuku`/`dhizuku`/`sai`/`installwithoptions`/`apkinstaller`/`rinstall`）与通用文件管理器（如 MT 管理器、ZArchiver），仅在设为系统默认或命中已知专用安装器时标「（推荐）」并跳过未知来源权限预检。
  - **掌阅 SmartOS 水波纹翻页加固**：`SmartOsWaterRipple.send` 发送主命令 `next-effect-type ...` 后追加 `epdc-force-next-post-mode 1000063` 防止连续翻页退化，且该补强命令必须包裹在**独立 `runCatching`** 中容错，绝不影响主命令成功或旧固件兼容。
  - **墨水屏硬件探测上报（免 ADB / 免 Root）**：Android 侧 `EinkDeviceProbe` 实行真白名单 + 敏感黑名单双过滤（拦截 `device_name`/`android_id`/`bluetooth_name`/`http_proxy`/`wifi_*`/`serial*` 等隐私键与 `/data/app/` 路径），4 段固件版本号转义加 `v` 防止误脱敏，同时确保 `uid=`/`token=`/`session=`/`cookie=` 等凭据键值严格脱敏；扫描系统 APK/JAR 统一采用 `ZipFile` 随机访问（仅打开匹配 `.dex` / `AndroidManifest.xml` / 关联 `lib/*.so` 条目，不顺带解压跳过条目，受 `16 MiB` 单文件与 `8s` 总预算约束），逐文件与逐条目包裹 `runCatching` 捕获 `Throwable`，遇畸形/非 UTF-8 条目仅记 `skipped_err` 绝不令整份报告失败；`collectServiceGetters` 每次反射调用前检查 `SystemClock.elapsedRealtime() >= deadlineMs`，`getprop` 进程挂异步 watchdog（`<= 1500ms` 或剩余预算）强制 `destroyForcibly()` 解除 `readLine()` 阻塞；三端容量严格对齐——**客户端上报体 `<= 56 KiB` UTF-8、HTTP `POST /api/v1/eink/probe` 请求体 `<= 64 KiB`、服务端持久化单条 `<= 56 KiB`・总文件 `<= 192 KiB`（最多保留 3 台设备）**。
- **易冲突改动**：删除 `file_paths.xml` 的 `updates/` 条目；在下载前调用 `cleanupStaleApks(..., 0L)` 清空更新目录或重进 Activity 时删掉在途 APK；后台下载完成后不检 `activityResumed` 直接 `startActivity` / `AlertDialog.show()`；把文件管理器误标「（推荐）」并绕过未知来源预检；将 `epdc-force-next-post-mode 1000063` 与主命令合并进同一异常块；在 `EinkDeviceProbe` 放宽白名单、退回 `ZipInputStream` 顺序解压、移除逐条目 `runCatching` / `deadlineMs` / `getprop` watchdog，或破坏客户端 `56 KiB` / HTTP `64 KiB` / 服务端 `56 KiB` 单条・`192 KiB` 总容量三端对齐。
- **破坏后果**：`FileProvider.getUriForFile` 抛异常退化至系统会话；InstallerX 异步读包失败或取消重试时整包重复耗流下载；切后台下载完卡死在「正在调用安装器…」；无专用安装器用户被文件管理器绕过未知来源权限预检；掌阅旧固件水波纹失效；探测报告泄露隐私、大 APK/畸形 ZIP/卡死 `getprop` 触发 OOM/崩溃/阻塞，或高价值二进制符号被服务端单条上限腰斩。
- **守卫单测**：`UpdateInstallerTest`（`android/app/src/test/java/io/github/xjogger/fakekomga115/updater/UpdateInstallerTest.java`）、`SmartOsWaterRippleTest`、`EinkWaterRippleTest`（`android/app/src/test/java/io/github/xjogger/fakekomga115/reader/ui/`）、`EinkDeviceProbeTest`（`android/app/src/test/java/io/github/xjogger/fakekomga115/shell/EinkDeviceProbeTest.kt`）、`TestSanitizeMultilineTextRedactsAndPreservesNewlines`、`TestRecorderEinkProbeRotationExportAndClear`（`internal/diagnostics/eink_probe_test.go`）、`TestPostEinkProbeAuthCSRFSizeLimitAndExport`（`internal/httpserver/eink_probe_test.go`）、`scripts/invariants-gate.test.cjs`。

### 6.9 漫画气泡点选放大复用已显示位图与无侵入交互边界
- **隐藏假设**：
  - 气泡识别与放大只读取阅读器已经展示的 `<img data-reader-page-image="true">` 解码像素（经 `canvas.drawImage` 取 `getImageData`），严禁二次 `fetch(`、`XMLHttpRequest`、`requestManager.requestImage`、`useReaderPageURL` 或 `URL.createObjectURL` 拉取页图，也不得触发归档解包/转码；画布被污染（cross-origin tainted）时直接放弃该次放大，不得追加网络请求。
  - 全页检测必须经 `new Worker(new URL('./BubbleDetectorWorker.ts', import.meta.url), { type: 'module' })` 的独立模块 Worker 执行，禁用 `?worker&inline`，避免长条漫检测阻塞主线程；Worker 超时/异常时仅回退到同一 `<img>` 的同步重读，仍不得联网。
  - 弹窗尺寸严格由 `computePopupScale` 决定：`footerHeight` 固定 `40`（底栏 `mt: '4px' + height: 36`），卡片 `gap: 0`，画布外层固定为 `flex: '0 0 auto'` 且宽高等于 `contentWidth/contentHeight`，极小气泡在 `minCardWidth: 176` 下只扩展卡片宽度、不拉伸位图；视口预算优先取 `window.visualViewport.width/height`，`placement` 在视觉视口坐标系夹紧后再加回 `offsetLeft/offsetTop`。
  - 交互不得污染上游阅读器：点击仅通过 `consumeBubbleClick` 谓词接管，长按/右键只调用 `suppressBubbleClickFor` 与 `suppressBubbleSwipeFor`（后者统一转发到 `suppressReaderSwipeFor`），`Escape` / `ArrowLeft` / `ArrowRight` / 关闭按钮必须 `stopPropagation`，弹窗打开期间禁用阅读器热键作用域；不得在 `ReaderBubbleMagnifier.tsx` 中重复直接调用 `suppressReaderSwipeFor`。
  - 自定义检测器只能通过 `registerBubbleDetectorProvider` 注册/注销，注销后必须回落到内置 `'classic-cv'`；来源令牌格式为 `<detector.id>@<detector.version>|<currentSrc>|<naturalW>x<naturalH>|<readerPageSrc>`，切换检测器或页图 src 必须使缓存失效。
- **易冲突改动**：为放大/描边功能新增页图 `fetch` 或对象 URL；把 Worker 改成内联 `?worker&inline` 或在主线程同步全页扫描；把 `footerHeight` 与卡片 `gap` 改回不一致的数值导致画布被 flex 拉伸；移除 `data-reader-page-image` 标记、`consumeBubbleClick` 桥接或 swipe 抑制钩子；把 `bubbleMagnifier` 写入 `GLOBAL_READER_SETTING_OBJECT` 使其泄漏到全局默认。
- **破坏后果**：打开气泡放大就让移动端单页产生 2× 流量、绕过 `?u=<userId>` 缓存隔离甚至触发归档整包解包；长条漫滚动时主线程卡死；弹窗轻微缩放即裁切气泡或宽高比失真；长按后误触发翻页、双跑点击或热键穿透到阅读器。
- **守卫单测**：`scripts/bubble-detector.test.cjs`（自动缩放 `1.95` 回归、`minCardWidth: 176` + `footerHeight: 40` 的卡片高度、`planBubbleBands(480, 120000) <= 64` 且覆盖全高、provider 注册/注销回落）、`scripts/invariants-gate.test.cjs`（9 个气泡模块均在 `apply-host.py` 复制清单、模块内禁止 `fetch(`/`XMLHttpRequest`/`requestManager.requestImage`/`useReaderPageURL`/`URL.createObjectURL`/裸页图 URL、Worker 构造与禁用 `?worker&inline`、`APP_METADATA`/`convertSettingsToMetadata`/`consumeBubbleClick`/`data-reader-page-image` 注册、`GLOBAL_READER_SETTING_OBJECT` 不含 `bubbleMagnifier`、默认关闭、`suppressReaderSwipeFor` 钩子与键盘 `stopPropagation`）。
