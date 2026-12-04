# Android 原生阅读器第三方许可

- 原生阅读器的 Jetpack Compose 界面、分页缩放、点击区与条漫分条渲染改编自 Mihon 贡献者的阅读器源码，保留 Apache-2.0 许可。MangaAlpha 适配了服务端页面加载、书架与账号集成，并加入单页配对的双页阅读。[Mihon v0.21.3](https://github.com/mihonapp/mihon/tree/v0.21.3)
- [Shihon](https://github.com/conezcc/Shihon)（conezcc 与 Mihon 贡献者）。掌阅 iReader SmartOS 4+ 墨水屏水波纹翻页反射调用方案参考自该 Apache-2.0 项目。
- [Subsampling Scale Image View 66e0db195d](https://github.com/tachiyomiorg/subsampling-scale-image-view/tree/66e0db195d)（Dave Morrissey、Tachiyomi 与后续贡献者）。APK 使用该 Apache-2.0 分支的分块缩放视图。
- [ImageDecoder e03b81e18a](https://github.com/mihonapp/image-decoder/tree/e03b81e18a)（ImageDecoder 贡献者）。APK 使用该 Apache-2.0 组件的 Android 解码接口及其 `libimagedecoder.so`。

- [stb_image_resize2 v2.51](https://github.com/nothings/stb_image_resize)（Jeff Roberts、Jorge L Rodriguez 及贡献者）。Android 阅读器通过 `libmangaresample.so` 使用该组件进行图像重采样，发行版采用 [MIT 许可](LICENSE-MIT-stb.txt)。

[Apache License, Version 2.0 全文](LICENSE-Apache-2.0.txt)
