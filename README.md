# dsh-dsml-leak-guard

中文 | [English](README.en.md)

DSH 插件。有些网关解析不了 DeepSeek 的工具调用，会把 DSML 控制标签当普通文本吐出来。宿主收到的是一个正常的停止信号，这一轮就这么静默结束了，而这条带标签的消息还会写进会话历史。插件把标签掐掉：整块只有标签的直接丢，一段正文后面跟着标签的就把标签剥掉，并让这一轮重试（标签后面确实有工具调用时照常执行）。

## 现象

一些 OpenAI 兼容网关（第三方中转、企业网关之类）在转发 DeepSeek 的工具调用时解析失败，会把内部的控制语法当正文发出来：

```text
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

对 DSH 来说，这就是一次普通的 `stop`：这一轮算正常完成，助手消息里只剩下这串标签。它一旦写进历史，后面每次请求都会带上它，模型也跟着模仿这种输出，泄漏就一路延续下去。

更常见的是第二种形状——先正常说一句话，再调工具，而网关只把工具调用那部分解析失败了：

```text
Let me check the log first.
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

同一个文本块里前半段是正文、后半段是标签。只认「整块都是标签」的守卫在这里会被整个骗过去，因为块的开头看着完全正常。

## 处理方式

插件包在 `llm/stream` 外面，按这几步处理：

1. 文本块先扣住开头几个字符，判断是正常正文还是泄漏的 DSML——纯标签块直接进丢弃通道，正文块立刻开始流式；
2. 正文流出去的时候只压住最后 16 个字符（比最长标签前缀还长），所以正文照常一个字一个字地出，标签被拆在多个增量里也不会提前漏出去；
3. 块内任何位置出现标签，就判定这次尝试中了网关 bug：该块剩下的内容不再外发，`block-end` 丢掉，标签进不了会话；
4. 如果整轮没有工具调用，把结尾的 `finish` 改写成 `EMPTY_RESPONSE`；
5. `@deepseek-ai/dsh-llm-retry` 默认把 `EMPTY_RESPONSE` 当可重试错误，于是自动重发请求（默认重试 5 次，间隔从 500 ms 起，指数退避）；
6. 标签后面真有工具调用（`finish` 是工具调用）时不动它，只把标签剥掉，工具照跑。

重试是一次干净的新请求：没有脏消息进历史，也不会插一条「继续」之类的合成消息。五次都失败时，这一轮以看得见的错误结束，而不是又静默停住。

标签写法按实测兼容这几种：`｜｜DSML｜｜`（全角双竖线，最常见）、`｜DSML｜`、`||DSML||`、`|DSML|`。

## 边界

只处理文本块，推理块不看，也不解析标签内部结构、不改写正文语义。

不缓存整段输出：正文块从第一帧就开始往外发，代价只是尾部 16 个字符的延迟，肉眼看不出来。

代价是命中标签时正文末尾最多 16 个字符可能被一起丢掉——那一轮本来就要重试，重试成功后这段文字是新的，不影响结果。

## 安装

### 从 GitHub 安装

```sh
dsh plugin --profile web add github:GoGoZeppeli-towa/dsh-dsml-leak-guard
```

### 从 npm 安装

```sh
dsh plugin --profile web add dsh-dsml-leak-guard
```

装完重启 `dsh web`。Desktop 版在「设置 → 插件」里安装，装完重启应用。

### 本地开发时手工挂载

在 profile 的 `cordis.patch.yml` 末尾加：

```yaml
- insert:
    - id: dsh-dsml-leak-guard
      name: "file:///绝对路径/dsh-dsml-leak-guard/lib/index.js"
```

路径里的空格要写成 `%20`。改完重启宿主。

如果之前用别的 id 手工挂过类似的守卫，先把那行删掉，不然同一条流会被包两层。

## 配置

没有配置项。判定规则在 `lib/index.js` 顶部的 `SEPS`、`MARKER_PREFIXES`、`TAG`、`TAIL` 里，改完跑一遍测试就行。

## 开发

```sh
npm test        # node --test，覆盖分类、纯标签丢弃、正文后跟标签、标签拆在增量里、标签落在尾部窗口、与工具调用共存、流中途结束
npm run check   # 语法检查
```

插件零依赖。`lib/index.js` 另外导出 `classify()`、`containsDsml()` 和 `guardStream()`，单测可以直接对着流打。

## 同类项目

- [Jessicaisleep/dsh-dsml-guard](https://github.com/Jessicaisleep/dsh-dsml-guard)：清洗正文里的标记，空轮时补一条「继续」，并区分可重试与不可重试的错误。
- [GooDAnDReaDY/dsh-dsml-artifact-guard](https://github.com/GooDAnDReaDY/dsh-dsml-artifact-guard)：流式清洗 DSML 和推理残渣，覆盖面更广。
- [liufeicc/dsh-dsml-guard](https://github.com/liufeicc/dsh-dsml-guard)：处理推理通道里泄漏成文本的工具调用。

这个项目的做法是窄：不解析标签内部结构，不改写正文语义，只做「剥掉标签 + 交给宿主自带的重试」。正常输出除了 16 个字符的尾部窗口之外不受影响。

## 变更

- 0.2.1：`engines.dsh` 放宽到 `>=0.2.1-rc.2 <0.5.0-0`，DSH 0.3 / 0.4 不再因为这个声明被启动预检禁用；流协议未变。
- 0.2.0：正文后带标签也能拦住了（以前只认整块纯标签）；正文仍然流式输出，只有尾部 16 个字符延迟。
- 0.1.0：只处理整块纯标签。

## License

MIT
