# Chrome 光标输入同步

这份本地源码基于 Open Browser Use 1.1.0。Chrome 扩展的版本详情中会显示 `1.1.0 · Foreground Cursor (local)`。请配套使用同一份源码中的扩展与 `packages/browser-client-rewrite/browser-client.mjs`。

## 调用方式

客户端在它管理的标签页内调用 `moveMouse`。前台指 Chrome 窗口当前选中且顶层文档可见的标签页。扩展读取真实的 `tab.active`，即使会话选中了后台标签，或焦点模拟使该页面报告可见，后台点击依然沿用原有流程。扩展不会主动切换标签或移动系统鼠标。与用户同时操作同一标签时，悬停、拖动和焦点可能互相影响。

| 选择 | 执行行为 |
| --- | --- |
| 前台，默认等待 | 按渲染坐标发送移动事件。确认终点后返回 `{ inputDispatched: true, frames: N, ... }`，客户端再点击。 |
| 后台，默认等待 | 发送原有动画消息，等到到达通知或 1000 ms 定时器触发。普通点击只发送按下与松开。显式移动仍按原有方式发送一次终点移动。 |
| `syncInput: false` | 只播放动画，复用原有到达通知。 |
| `waitForArrival: false` | 异步展示位置，保留拖动时由调用端控制按键状态的行为。 |

扩展在 `getInfo().metadata.cursorInput` 中标识能力。后台默认调用保留原 SDK 的空返回值。显式指定 `syncInput: true` 并等待时，后台返回 `{ inputDispatched: false, displayOnly: "background" }`，配套客户端由此识别原有流程。旧同步客户端可能把这条回复视为失败。直接使用 CDP 的调用方也应等待移动完成后再点击。

前台移动途中切走标签、文档变为隐藏或输入失败时，配套客户端会中止当次点击。超时或缺失回执不能作为后台标记。请勿对同一标签并发发起两次移动。Chrome 可能显示调试提示。若加载为新的未打包扩展，Native Messaging 主机需要允许对应的扩展 ID。

## 实现

内容脚本保留原有短程弹簧、长程 Bézier 和动画计时器。仅在前台同步时，扩展服务工作线程才为本次移动打开到指定标签页顶层文档的专用连接。每次显示新位置时，内容脚本把同一逻辑中心坐标发给工作线程，由它用 `Input.dispatchMouseEvent` 向该标签页发送移动。

在 Chrome 处理当前事件期间，下一帧的计算照常进行。每次至多有一条输入处于传输中。输入延迟时只暂存最新姿态，避免排队。确认返回后立即显示并提交待发位置，不再多等一次刷新。终点受保护，只有其输入成功后客户端才按下鼠标。页面导航、调试器分离、无效位置或超时会终止请求。滚动、按键、拖动及扩展权限维持原状。Electron 继续使用纯渲染模式。

`samples` 为动画计算的移动位置数，`frames` 为确认的输入数，`skipped` 为合并的未展示位置数。浏览器自身也可能合并事件。应单独统计网页实际收到的移动。事件触发时读取的 CSS 坐标用于核对逻辑位置，无法据此测量显示器的出帧时刻。

## 复测

从源码根目录运行以下命令。集成测试使用独立 Chrome for Testing 配置、回环 HTTP 和临时扩展副本。它将 Native Messaging 替换为测试入口，限制测试副本的主机访问范围，结束后移除临时配置。无需改动日常浏览器。可用 `--overlay-only` 对照纯动画。

```sh
node --test apps/chrome-extension/*.test.mjs packages/browser-client-rewrite/test/*.test.mjs
node packages/open-browser-use-electron/scripts/generate-cursor.mjs --check
CHROME_FOR_TESTING="/path/to/Chrome for Testing" node scripts/test-cursor-input.mjs
CHROME_FOR_TESTING="/path/to/Chrome for Testing" node scripts/test-cursor-input.mjs --visibility
bash scripts/package-chrome-extension.sh
```

加上 `--visibility` 会在同一窗口打开另一个标签页，验证后台保留动画请求、网页收到点击且没有沿途移动、原标签没有被激活。随后验证切回恢复同步，以及移动中途切走时取消。

另用独立 Chromium 141 和本地测试页对照 `main`（`97ca258`）与本次修改。两版分别使用各自的浏览器客户端和扩展，测试用回环连接替代 Native Messaging。每版运行三轮，每轮在同一后台标签连续点击两次。两版网页各收到 6 次点击和 0 次移动，坐标、按下与松开顺序一致，均未激活目标标签。首次点击耗时中位数分别为 1287 ms 和 1290 ms，第二次分别为 514 ms 和 502 ms。时间包含动画等待和客户端导航检查。

### 前台轨迹同步的历史性能对照

将七点网页的 HTML 路径和 JSON 输出路径依次传给脚本可以复测同一画布。脚本验证页面事件、坐标和点击顺序。另一次完整链路对照使用实际扩展包、独立 Native Messaging 主机和配套客户端，每版三轮。统计从第 1 次点击到第 7 次点击，排除进入起点的动作。

| 模式 | 六段移动累计中位数 | 首尾点击间隔中位数 | 网页收到的 mousemove |
| --- | ---: | ---: | --- |
| 原版纯动画 | 2703.0 ms | 4210.3 ms | 0、0、0 |
| 首版逐帧串行 | 3147.1 ms | 4663.4 ms | 95、96、95 |
| 新版同步 | 2789.1 ms | 4300.4 ms | 156、167、162 |

每轮新版计算了 181 个位置，确认的输入均在页面收到。三轮共 485 个 pointermove，事件与光标逻辑中心偏差低于 0.006 CSS 像素。mousemove 会取整，两种事件计数不相加。首尾点击间隔包含六次页面导航检查，合计约 1.5 秒。结果来自同一台机器的无头 Chrome for Testing，机器负载及刷新率会影响采样数。
