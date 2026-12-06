# android/AGENTS.md

> 修改官方 Android 壳层、WebView 代理、`gomobile` 桥接或原生 Mihon Compose 阅读器前，必须先查阅 [docs/INVARIANTS.md](../../docs/INVARIANTS.md) 第 6 节。

## 关键文件

- `app/src/main/AndroidManifest.xml` / `MainActivity.java`：活动配置与 WebView 壳生命周期。
- `shell/OriginWebRequests.java` / `assets/reader-return.js`：条件缓存代理与返回首页兼容脚本。
- `NativeReaderActivity.kt` / `reader/data/ReaderPageStore.kt` / `reader/data/ReaderProgress.kt`：原生阅读器页流、去重与离线进度队列。
- `app/src/test/...`：JVM、Robolectric 与 Roborazzi 单元测试。

## 硬边界（6 条）

1. **`WebResourceResponse` 严禁传入 `300..399` 状态码**：
   - `OriginWebRequests` 拦截本机或非版本化资源时，须通过内存条件缓存发送 `If-None-Match` 并将服务端 `304` 透明还原为 `200` + 缓存体返回，严禁直接把 `304` 交给 Chromium WebView。
2. **`ReaderPageStore` 保持同页 HTTP `singleflight` 去重**：
   - 当前页展示与相邻页预取命中同一页时只发起一次 HTTP 下载，且取消预取协程不得打断展示页正在使用的共享下载流。
3. **`NativeReaderActivity` 保留关键 `configChanges`**：
   - `AndroidManifest.xml` 必须保留 `uiMode|smallestScreenSize`（连同 `orientation|screenSize|screenLayout|keyboardHidden`），避免系统深浅色切换或分屏/折叠屏变化销毁重建阅读器。
4. **离线阅读进度按 `(origin, userId)` 严格隔离持久化**：
   - `ReaderProgress` 离线失败队列须按服务器源与账号分桶持久化，携带单调序列头重放；遇 `404` 等不可重试错误须丢弃该条并继续重放其余条目。
5. **`reader-return.js` 自动让位与 ES5 / 命名空间隔离**：
   - `reader-return.js` 检测到 `window.__mangaalphaOnReaderReturn`（或原生标记）存在时必须立即让位，防止返回首页双跑刷新；桥接脚本保持低版本 WebView 兼容，常规（`android.reader.*`）与电纸书（`android.reader.eink.*`）设置严格隔离。
6. **无本地 SDK 时走云端验证**：
   - 本地可运行 `gradle -p android --no-daemon :app:testDebugUnitTest`，缺少环境时在个人 Fork 触发 `Android` 或 `Extended Verification` 工作流验证。

## 关键守卫单测

- `OriginWebRequestsTest`、`ReaderPageStoreHttpDeduplicationTest`、`NativeReaderLifecycleTest`、`ReaderProgressTest`、`ReaderReturnScriptTest`
