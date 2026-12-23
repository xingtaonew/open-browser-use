## [2026-12-24 01:36] | Task: 将 Chrome 轨迹同步限定在选中且可见的标签页

### 🤖 Execution Context

- **Agent ID**: Codex
- **Base Model**: GPT-6
- **Runtime**: macOS arm64、Node.js 24、Chromium 141

### 📥 User Query

> 之前增加的鼠标轨迹同步只对前台生效，后台标签的行为和改动前的 main 分支保持一致。

### 🛠 Changes Overview

**Scope:** Chrome 扩展、浏览器客户端、CLI 帮助、Electron 生成文件及测试文档。

**Key Actions:**

- 扩展依据 Chrome 标签选中状态及顶层文档可见性选择同步输入或原有动画。
- 后台保留到达通知及等待上限。配套客户端识别明确的后台回复，点击不增加移动命令，显式移动仍投递一次终点。
- 前台移动过程中切走或输入失败时中止操作。保留并行动画、拖动按键状态及现有权限。
- 在本地回环页比较原版与本次修改，三轮后台点击的事件与坐标一致。加入可重复运行的可见性测试。

### 🧠 Design Intent (Why)

隐藏标签页可能无法及时确认移动事件，阻塞后续点击。以 Chrome 的真实选中状态配合文档可见性判断，可涵盖会话逻辑选中和焦点模拟两种场景。前台失败仍需向调用端报告。

### 📁 Files Modified

- `apps/chrome-extension/{background.js,content-cursor.js,cursor-input.test.mjs,manifest.json}`
- `packages/browser-client-rewrite/browser-client.mjs`
- `packages/open-browser-use-electron/src/cursor.generated.ts`
- `cmd/open-browser-use/main.go`
- `scripts/test-cursor-input.mjs`
- `README.md`、`README.zh-CN.md`、`docs/ARCHITECTURE.md`、`docs/cursor-input.md`
- `docs/exec-plans/completed/2026-12-24-foreground-cursor.md`
