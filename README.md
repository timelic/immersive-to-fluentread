# 沉浸式翻译规则转流畅阅读

把沉浸式翻译的网页适配规则转换成流畅阅读可导入的 v1 JSON。仓库也提供一份可直接导入的 GitHub 规则，可保护文件名、目录名和代码，同时翻译 README、Issue、PR 等正文。

## 只优化 GitHub

下载 [fluentread-github-rules.json](https://raw.githubusercontent.com/timelic/immersive-to-fluentread/main/fluentread-github-rules.json)，按下文步骤导入。规则沿用转换器生成的 GitHub 规则 ID，合并时会更新对应规则。使用两份规则包时，先导入完整包，再导入这份 GitHub 规则。

## 生成完整规则包

需要 Node.js 20 或更新版本，以及 Google Chrome 或兼容的 Chromium。macOS 默认使用「应用程序」目录中的 Google Chrome。其他位置可用 `--chrome` 或 `CHROME_BIN` 指定浏览器可执行文件。转换器用临时浏览器配置调用 `Element.matches()` 校验选择器语法。

```sh
git clone https://github.com/timelic/immersive-to-fluentread.git
cd immersive-to-fluentread
node convert.mjs
```

默认从沉浸式翻译的官方仓库下载当前配置。公开配置仓库未标注许可证，因此完整规则包和转换报告由使用者在本地生成。

- `fluentread-rules.json` 可直接导入流畅阅读。
- `conversion-report.json` 记录输入文件的 SHA-256、输出规则、跳过原因和未转换字段。

可用 `--input` 读取已有快照，用 `--output` 和 `--report` 设置输出路径。运行 `node convert.mjs --help` 查看完整参数。

```sh
node convert.mjs --input /path/to/default_config.json
```

## 导入流畅阅读

1. 打开 **设置 → 工具与学习 → 网站规则 → 正文适配 → JSON 与备份**。
2. 选择 **导入并合并**，选中规则 JSON，然后点击 **保存并应用**。
3. 用「生效预览」检查目标网址是否命中规则。刷新网页后重新翻译，确认识别范围。

合并时，同 ID 的规则会更新。上游删除或改名的条目，可以在流畅阅读中手动移除旧规则。

## 转换范围

- 域名、简单路径和可表示的路径排除会转换为流畅阅读的匹配字段，域名分开输出。流畅阅读的 `*.example.com` 也会命中根域。报告会标记这类差异和无法表达的排除条件。
- 正文选择器以 `augment` 模式补充通用正文识别。普通容器允许继续识别内部段落，显式原子块保留为原子块。排除、原文保护和动态变化忽略分别映射到相应字段。
- 计算站点字段的普通 `.add` 和 `.remove`，保留流畅阅读自己的全局默认规则。版本限定字段、DOM 匹配条件、注入样式和图片、字幕、PDF 专用配置会记录在报告中。

## 上游参考

- [沉浸式翻译发布的默认配置](https://github.com/immersive-translate/config/blob/main/dist/default_config.json)
- [沉浸式翻译自定义规则说明](https://immersivetranslate.cn/docs/advanced/)
- [流畅阅读网站适配格式](https://github.com/FluentRead/FluentRead/blob/v0.0.42/docs/maintainers/product-reference/site-adaptation-20260906.md)
