# 纯合成性能回归

三层可以独立运行。所有浏览器场景使用合成目录和归档，服务端与 WebDAV 均绑定随机回环端口。

## 1. Go 查询门禁与服务端基准

第 1 层确定性结构门禁已随 `go test -race ./...` 自动纳入日常 `CI`（`.github/workflows/test.yml`），也可定向单跑或运行第 2 层 Go 基准：

```bash
# 第 1 层：SQLite 查询计划（无 sqlite_stat1 与 ANALYZE 双态）与零隐式拆包 / 反 N+1 门禁
go test -v ./internal/database -run TestPerf
go test -v ./internal/httpserver -run TestPerf

# 第 2 层：Go BenchmarkPerf（FK115_PERF_SCALE 支持 smoke / medium / c1，默认 smoke）
FK115_PERF_SCALE=c1 go test -run '^$' -bench 'BenchmarkPerf' -benchmem -benchtime=3x ./internal/perfbench/...
```

Go HTTP 基准以管理员会话测量 `admin/status`、`admin/cache`、`admin/libraries` 和 `admin/jobs`（最近 25 条扫描任务）。书架和后台场景在每轮冷态计时前推进书架修订号，并使 `GlobalPerformance` 聚合缓存和 `/admin/api/cache` 的 5 秒内存缓存失效。热态先执行预热请求。两者均保留操作系统和 SQLite 页缓存。Go 子基准用 `-cold` 标记冷态，`-benchmem` 报告每次请求的分配字节数与分配次数。

## 2. 生成离线夹具

编译 `cmd/perfseed` 后，先用 `smoke` 检查流程，再按需使用 `medium` 或 `c1`。`c1` 包含约 50 万卷目录记录和约 500 MB 归档索引溢出页。为母本、生成期间的 SQLite WAL 和串行运行的数据库副本预留磁盘空间。

```bash
mkdir -p .cache/perf
CGO_ENABLED=0 go build -o .cache/perf/perfseed ./cmd/perfseed
.cache/perf/perfseed --scale c1 --seed 20261203 --out-dir .cache/perf/c1
```

v2 母本包含 `slots.json`、`data/fake-komga-115.db`、`data/bangumi/bangumi-archive.db`、`catalog/` 和 `archives/`。自动生成使用带版本号的缓存键。Go HTTP 基准使用 v2 母本，浏览器的 `--fixture-dir` 也支持显式传入旧母本。

| 规模 | 物理卷归档索引 | 下载统计 | 磁盘缓存记录 | Bangumi 词条 / 单行本关系 |
| --- | ---: | ---: | ---: | ---: |
| `smoke` | 240 | 600 | 200 | 500 / 250 |
| `medium` | 3,000 | 10,000 | 2,000 | 5,000 / 2,500 |
| `c1` | 30,000 | 100,000 | 20,000 | 40,000 / 20,000 |

每条物理卷索引含 48 页，JSON 为 16,000–17,000 字节，在 4 KiB SQLite 页上产生 3–4 个真实溢出页。符合联合层优先级和大小条件的联合卷另存空页表和索引统计。磁盘缓存仅写 SQLite 记录，涵盖 `range`、`page` 和生产使用的 `pdf-pages`。合成 Bangumi 离线库沿用生产表结构，省略计数元数据以覆盖已有离线库的启动加载路径。

本地合成书库根路径位于 `catalog/` 或 `archives/` 内。WebDAV Mock 的远程目录相对于 `archives/`。已初始化母本的 `slots.json` 在 `credentials.admin`（兼容 `auth`）提供合成登录信息，未初始化的母本在运行副本中完成设密。

场景使用 `bigSeriesId`、`medianSeriesId`、`oneshotSeriesId`、`unionSeriesId`，以及 `firstBookId`、`midBookId`、`lastBookId`、`unionBookId`。阅读器槽位优先读取 `syntheticCbzBookId`、`syntheticWebdavCbzBookId`、`syntheticPdfBookId`（兼容 `localCbzBookId` / `webdavCbzBookId` / `localPdfBookId`），以及 `commonTag`、`rareTag` 和 `ftsQuery`。缺少阅读器槽位时，会按提供商和合成文件名查找 `synthetic-50p.cbz` 与 `synthetic*.pdf`。无 WebDAV 阅读器卷时，该场景显示为 `SKIPPED`。可用零基 `deepPage` 指定目标页，默认跳至索引 999，并限制在夹具实际的分页范围内。

## 3. Chromium 端到端

系统 Python 3.9+ 可直接跑标准库单测。浏览器实跑需要安装 Python Playwright 和 Chromium，可使用 PATH 中的 `playwright-python`。每个待测二进制都应嵌入对应版本的阅读器产物。

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/perf -p 'test_*.py' -v
PYTHONDONTWRITEBYTECODE=1 playwright-python scripts/perf/perf_bench.py --help
bash scripts/build-reader.sh
CGO_ENABLED=0 go build -o .cache/perf/candidate ./cmd/server
```

单版本快速运行会自动生成并缓存母本。

```bash
PYTHONDONTWRITEBYTECODE=1 playwright-python scripts/perf/perf_bench.py \
  --candidate-binary .cache/perf/candidate \
  --perfseed-bin .cache/perf/perfseed --cache-dir .cache/perf \
  --scale smoke --seed 20261203 --profiles lan --rounds 1
```

跨版本比较复用第 2 层母本。示例中的基线二进制需预先构建。

```bash
PYTHONDONTWRITEBYTECODE=1 playwright-python scripts/perf/perf_bench.py \
  --fixture-dir .cache/perf/c1 --baseline-binary .cache/perf/baseline \
  --candidate-binary .cache/perf/candidate --profiles lan,wan --rounds 3 \
  --out-json .cache/perf/results.json --out-md .cache/perf/results.md
```

每种网络配置按轮次交错运行 A → B、B → A、A → B。每轮为每个版本分别复制数据库并重新绑定 Mock 的 WebDAV 地址。v2 副本保留合成归档索引和缓存统计，实测 CBZ、PDF、加密 CBZ 和 WebDAV 阅读槽位保持无缓存。省流冷开书再使用一份独立副本。启动就绪和书架／FTS 预热单独计时。`lan` 无延迟、无限速。`wan` 注入 80 ms Chromium 延迟、10/5 Mbps 下行／上行，以及独立的 80 ms WebDAV 请求延迟。

- 每轮原图场景登录后、书架预热前，依次打开 `admin.overview`、`admin.settings`、`admin.libraries` 和 `admin.jobs`。各页报告对应的 Status、Cache、Libraries 或 Scans 接口耗时 `api_response`，以及页面主要内容可见耗时 `*_visible`。四页均要求 Range、整包 GET 和 HTTP 5xx 计数为零。
- 场景涵盖首页 FCP 和首批卡片、标签／FTS／深分页、系列及单卷详情、50 页 CBZ 冷开书和翻页、跳至未请求过的第 35 页、以及 12 页 PDF 首图。旧版缺少页码输入框时使用分页 URL。
- API 耗时取自 CDP 的请求开始至响应传完，包含模拟网络。传输字节取自 Chromium 的编码后传输量。十页翻页汇总按每次按键至目标页可见并完成解码计算，报告均值、P95 和最慢耗时。
- 冷开书的 `page_index_api` 是浏览器 `/pages` 单请求耗时。v3.7.0+ 并发预取会占满同源连接池，单请求排队增加属于首图解码总耗时下降 54% 的预期取舍。后端独立 `/pages` 耗时见 Go 基准的 `reading/cbz-index`。
- 浏览阶段出现任何 Range 或整包 GET、任一阶段出现大归档整包 GET 违规或 HTTP 5xx、以及省流头缺失均判定 `FAIL`。省流以同轮原图传输量为基准，要求冷开书的首图和第 2–11 页的合计分别减少至少 20%。缺少账号省流功能的旧基线（例如 `v3.6.3`）省流场景显示为 `SKIPPED`，当前版仍执行门禁。
- P95 回归要求同时超过 +20% 和绝对门槛（API +10 ms，浏览器 +100 ms），且至少两轮超线。改善同时低于 −15% 和 −50 ms 时显示 `IMPROVED`。`FAIL` 或 `REGRESSION` 的退出码为 1。
- 可用 `python3 scripts/perf/mock_webdav.py <合成归档目录>` 单独启动 Mock。默认拦截大于 1 MiB 的归档整包 GET。传入 `--allow-full-get` 可放行，同时保留违规计数。

## 4. 在 GitHub Actions（含个人 Fork）中云端运行

本机缺少 Go、Node.js 或 Playwright/Chromium 时，无需配置任何 Secrets，可直接在仓库（或个人 Fork 开启 Actions 后）手动触发 **Actions → `Performance Benchmark`（`.github/workflows/perf-bench.yml`）→ `Run workflow`**：

- 选择目标分支与 `scale`（快速验证选 `smoke` / `medium`，发版前全量选 `c1`）；
- 可选填入 `baseline_ref`（如 `main` 或 `v3.7.0`）自动在隔离目录构建基线二进制并执行跨版本交错对比；
- 运行结束后直接在 Job Summary 查看对比表，并可下载 `perf-report-<scale>` Artifact 获取完整 Markdown 与 JSON 报告。
