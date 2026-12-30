# dsh-think-summary-en

[![CI](https://github.com/Sicaduj/dsh-think-summary-EN/actions/workflows/ci.yml/badge.svg)](https://github.com/Sicaduj/dsh-think-summary-EN/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-0.4.1--alpha.1-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[English](README.md)

一款面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的英文插件，可将每个推理步骤转换为**一到两句简明易懂的英文进度说明**，让长时间的智能体运行过程也便于快速浏览。完整思维链仍只需点击一下即可查看。

本项目是采用 MIT 许可证的 [Drifter-yh/dsh-think-summary](https://github.com/Drifter-yh/dsh-think-summary) 插件（上游 v0.3.0）的英文改写版本。这是一个社区项目，与 DeepSeek AI 无关联，也不由 DeepSeek AI 维护。

## 近期更新

- **可编辑的 Think Summary 设置。** 可在 **Settings → Think Summary** 或 **Plugins → dsh-think-summary-en → Configure** 中实时编辑配置。表单会在输入时校验，宿主端 schema 还会再次校验；选择 **Save changes** 时只写入发生更改的字段，并提供 **Discard** 操作。页面会显示加载中、只读和不可用状态，并在并发保存导致冲突时保留你的草稿。
- **可编辑的摘要长度与速率限制。** `maxProgressChars`（默认 240，范围 40–4000）同时控制提示词与返回文本的长度；保存后的更改无需重启即可应用到下一次摘要；非默认的字符上限会使用独立的缓存键，因此此前被截断的摘要会按新的长度重新生成。`rateLimit`、`rateWindowMs` 和 `rateRetryMs` 均可编辑，浏览器的滑动窗口限流器会实时采用这些更改。
- **可编辑的并发限制。** `maxConcurrentRequests`（默认 3，范围 1–64）限制浏览器同时进行的摘要请求数，`maxConcurrentCalls`（默认 2，范围 1–64）限制宿主端同时进行的模型调用数。多余的工作会在先进先出队列中等待；保存后的更改会实时生效，状态端点会报告这两项上限。
- **可编辑的摘要外观。** 字体族、字号、字重、字体样式、行高和文字颜色仅应用于摘要文本和折叠状态下的回退预览。实时预览使用尚未保存的草稿值，**Discard** 会将其恢复为已保存的值。保存后的样式会以内联方式应用于已渲染的行和回退预览，并立即更新已挂载的行；Thinking 标题、状态标签和展开后的原始推理仍保持 Harness 自身的样式。
- **英文改写与 DeepSeek Flash 默认设置。** 提示词、解析器、界面和文档均使用英文，默认路由为官方 DeepSeek API（`deepseek-official` / `deepseek-flash`）。进度摘要会缓存在宿主端和浏览器端，对进行中的相同请求去重，并受宿主端调用预算和客户端速率限制约束。参见[工作原理](#工作原理)、[成本与延迟](#成本与延迟)和[隐私与安全](#隐私与安全)。

发布状态：当前版本为 0.6.0，详见 [CHANGELOG.md](CHANGELOG.md)。该版本更新了对 DeepSeek Harness `0.4.1-alpha.1` 的兼容性，并包含可编辑的设置页、摘要长度、速率限制、并发和外观控件。

## 问题所在

Harness 渲染的是模型**原始的**思维链。在长任务中，这意味着：

- 折叠时：只有一行提供不了多少信息的摘录，再加上类似“运行了命令、读取了文件、搜索了代码”的步骤列表；
- 展开时：几千字的意识流，顺序就是模型想到哪儿就写到哪儿。

Codex 的体验之所以不同，是因为它显示的是**由模型自己生成的摘要**（OpenAI 的推理摘要通道）。DeepSeek 没有这样的通道，因此本插件会为每个已结束的步骤额外发起一次低成本调用，在本地生成摘要。

## 功能概览

之前：

```text
› Thinking   我需要查明折叠后的行为何仍显示旧标签。我会先检查
             客户端字符串，再检查宿主端提示词和测试。
```

之后：

```text
› Thinking · Progress
  我发现客户端中的标签已经过时，会在重新运行测试前先更新它们。
```

点击该行即可阅读原始推理，Markdown 渲染效果与之前完全一致。

若要获得类似 Codex 的体验（每个步骤结束后无需展开就能显示一行进度），请在 profile 的 `cordis.patch.yml` 中为 `ui-chat` 设置 `collapseTiming: next-input`。这样，最新一轮会保持展开，直到你发送下一条消息。

## 安装

从 GitHub 安装：

```bash
dsh plugin --profile <your-profile> add github:Sicaduj/dsh-think-summary-EN
```

或克隆仓库并安装本地目录：

```bash
git clone https://github.com/Sicaduj/dsh-think-summary-EN.git
dsh plugin --profile <your-profile> add ./dsh-think-summary-EN
```

部分构建还会在 **Settings → Plugins** 下提供插件注册表。安装后请重启一次 Harness：宿主端部分以派生模块的形式加载，无法热替换。

## 设置

打开 **Settings**（账户菜单 → **Settings**，或在 Windows/Linux 上按 `Ctrl+Alt+,`），然后在侧边栏中选择 **Think Summary**。同一表单也可从 **Plugins → dsh-think-summary-en → Configure** 打开。

该页面通过 DSH 共享的配置表单服务实时编辑插件配置：

- 提供商和模型
- 启用或禁用摘要
- 最大输入字符数、最大输出 token 数、最大摘要字符数和最小输入字符数
- 每个窗口的摘要请求数、速率窗口时长和暂停后的重试间隔
- 浏览器同时请求数和模型调用数的上限
- 单次调用超时
- 每个会话和每个进程的调用上限
- 摘要排版：字体族、字号、字重、字体样式、行高和文字颜色

选择 **Save changes** 时，只会发送自开始编辑以来发生更改的字段。输入无效值时会显示内联错误，并禁用保存操作。通过校验的更改还会由宿主端 schema 再次验证，无需重启插件即可立即生效，并持久化到 profile 的 `cordis.patch.yml` 中。在配置表单就绪前，页面会显示加载提示。当 profile 配置为只读时，页面会说明这一点，并禁用字段和保存操作；当配置表单不可用或配置条目尚未就绪时，页面会改为显示不可用提示。

**Discard** 会将表单和外观预览恢复为最近一次接受的值。如果另一位编辑者先保存了同一个 profile，保存操作会报告冲突并保留你的草稿；此时请选择 **Discard** 加载最新值，再重新编辑。

## 默认值与配置

该插件包的条目位于 `cordis.patch.yml` 中，默认使用官方 DeepSeek API 路由：

- **Provider:** `deepseek-official`（界面显示为 **DeepSeek API**）
- **Model:** `deepseek-flash`（界面显示为 **DeepSeek-V4.1-Flash**）
- **Maximum input:** `maxInputChars: 12000`
- **Maximum summary:** `maxProgressChars: 240`

可使用上面的设置页，也可直接在 profile 的 `cordis.patch.yml` 中覆盖以下值：

```yaml
- id: think-summary-en
  name: 'dsh-think-summary-en'
  config:
    provider: deepseek-official       # 任意已注册的 LLM 路由
    model: deepseek-flash             # DeepSeek-V4.1-Flash
    enabled: true                     # 总开关；false 表示不发起模型调用
    maxOutputTokens: 2000             # 推理 + 回答 token 的总预算
    maxInputChars: 12000              # 超长轨迹保留首尾、截去中间
    maxProgressChars: 240             # 摘要输出在单词边界处截断
    maxCallsPerSession: 300           # 单会话成本上限
    maxCallsTotal: 600                # 单进程成本上限
    rateLimit: 60                     # 每个速率窗口允许的浏览器请求数
    rateWindowMs: 600000              # 滑动窗口长度（10 分钟）
    rateRetryMs: 60000                # 暂停行重试间隔（1 分钟）
    maxConcurrentRequests: 3          # 浏览器同时进行的摘要请求数
    maxConcurrentCalls: 2             # 同时进行的模型调用数
    summaryFontFamily: ''             # 留空则继承界面字体；也可填写 'Georgia, serif' 等
    summaryFontSize: 13               # 摘要文字大小，单位像素（9-48）
    summaryFontWeight: '400'          # 300、400、500、600、700 或 800
    summaryFontStyle: normal          # normal 或 italic
    summaryLineHeight: 21             # 摘要行高，单位像素（12-72）
    summaryColor: ''                  # 十六进制文字颜色，例如 '#d6d6d6'；留空则继承主题颜色
```

| 配置项 | 默认值 | 设置界面 | 含义 |
| --- | --- | --- | --- |
| `enabled` | `true` | 是 | 总开关。设为 `false` 时保留界面，但不发起任何模型调用。 |
| `provider` / `model` | `deepseek-official` / `deepseek-flash` | 是 | 用于生成摘要的路由（DeepSeek-V4.1-Flash）。 |
| `maxInputChars` | `12000` | 是（100–200000） | 超过此字符数的推理内容会保留首尾、截去中间。 |
| `maxOutputTokens` | `2000` | 是（50–32768） | 补全的总预算。 |
| `timeoutMs` | `25000` | 是（1000–300000） | 单次调用超时时间。 |
| `minChars` | `160` | 是（160–100000） | 短于该值的步骤不会生成摘要；160 为强制下限。 |
| `maxProgressChars` | `240` | 是（40–4000） | 超过该字符数的进度摘要会在单词边界处截断，并加上省略号。 |
| `rateLimit` | `60` | 是（1–10000） | 每个滑动速率窗口内允许的浏览器摘要请求数。 |
| `rateWindowMs` | `600000` | 是（1000–3600000） | 客户端滑动速率窗口的长度，单位为毫秒。 |
| `rateRetryMs` | `60000` | 是（1000–600000） | 被限速的行在重试前等待的时间，单位为毫秒。 |
| `maxConcurrentRequests` | `3` | 是（1–64） | 浏览器可同时进行的摘要请求数上限；多余请求按顺序等待。 |
| `maxConcurrentCalls` | `2` | 是（1–64） | 宿主端可同时向所配置模型发送的摘要调用数上限；多余调用按顺序等待。 |
| `maxCallsPerSession` / `maxCallsTotal` | `300` / `600` | 是（0–10000 / 0–100000） | 硬性成本上限；设为 0 会禁用调用。 |
| `summaryFontFamily` | `''`（继承） | 是（最多 200 个字符） | Thinking 摘要文本的 CSS `font-family`。留空则继承界面字体。 |
| `summaryFontSize` | `13` | 是（9–48） | 摘要文字大小，单位为像素。 |
| `summaryFontWeight` | `'400'` | 是（300、400、500、600、700、800） | 摘要文字字重。 |
| `summaryFontStyle` | `normal` | 是（`normal`、`italic`） | 摘要文字样式。 |
| `summaryLineHeight` | `21` | 是（12–72） | 摘要行高，单位为像素。 |
| `summaryColor` | `''`（继承） | 是（6 位十六进制颜色或留空） | 摘要文字颜色，例如 `#d6d6d6`；留空则继承主题文字颜色。 |
| `cacheFile` | `~/.dsh/storages/think-summary-en/cache.json` | 否（仅限 profile 文件） | 持久化缓存；启动时读取。 |

排版设置仅影响 Thinking 标题下的摘要文本块，以及在无可用摘要时显示的折叠回退预览。Thinking 标题、状态标签和展开后的原始推理仍保持 Harness 自身的样式。将 **Summary font family** 留空即可继承界面字体，也可输入 CSS 字体族列表，例如 `Georgia, 'Times New Roman', serif`。**Summary appearance** 卡片包含一个实时预览块，使用当前尚未保存的草稿值，因此可在保存前检查字体族、字号、字重、字体样式、行高和颜色；**Discard** 会将预览恢复为已保存的值。保存后的值会以内联样式应用于已渲染的摘要行和折叠回退预览；已保存的设置发生变化时，已挂载的行会立即更新。颜色控件由原生取色器、十六进制颜色输入框和 **Use theme color** 按钮组成，点击该按钮可恢复为继承当前主题的文字颜色。

宿主会自动选择所配置模型的最低推理强度。在 `deepseek-official/deepseek-flash` 上，该值为 `off`，从而保持摘要调用的低成本与高速。

应急开关：在浏览器中执行 `localStorage.setItem('dsh-think-summary.enabled', 'false')`，即可只为该页面禁用请求，而无需改动 profile。

## 工作原理

```text
浏览器                                               宿主进程
┌───────────────────────────┐   POST /summarize   ┌──────────────────────────────┐
│ 遮蔽 assistant-step       │ ──────────────────▶ │ ctx.llm.stream()             │
│ 折叠态 → 进度行           │ ◀────────────────── │ provider/model 来自配置      │
│ 展开态 → 原始推理         │      1–2 句话       │ 内容哈希缓存 + 预算          │
└───────────────────────────┘                     └──────────────────────────────┘
```

- 客户端以 `priority: -1` 注册 `conversation.chat.node`，用于 `assistant-step`；内容块过滤方式与内置渲染器完全一致（`groupPart` 规则，处理 `text` / `reasoning` / `image`；工具调用仍是独立节点）。
- 仅在步骤**结束**后请求摘要，绝不会在流式生成过程中请求。
- 宿主端提示词要求针对英文推理轨迹，用自然的英文给出 1–2 句进度说明，长度不超过所配置的 `maxProgressChars`（默认 240），且不得包含项目符号、代码或 Markdown。解析器还会移除意外出现的列表、标题、代码围栏以及 `Progress:` 等标签，只保留前两句。它还会保留小数和常见缩写，并在单词边界处将结果限制在 `maxProgressChars` 以内。
- 摘要的缓存键是对提示词版本、非默认的进度字符上限和截断后的推理文本计算 SHA-1 得到的，因此只要对应条目还在，重复的推理轨迹就会直接从缓存返回，而不会发起新的模型调用。每次请求都会读取当前的 `maxProgressChars`；非默认值会改变缓存键，所以调高上限后，此前按默认长度截断的摘要不会被复用。过时的中文摘要不会被复用，磁盘缓存则会在重启后保留。
- 客户端会在内存中缓存摘要，并让相同文本共享同一个进行中的请求；某行卸载时，只有在没有其他行还需要该请求的情况下，请求才会被取消。失败的步骤在十分钟内不会重试，连续五次请求失败则会暂停新请求一分钟。
- 运行时偏好以 volatile 字段的形式声明在导出的 `Config` schema 中。设置页通过 DSH 的 `configForms` 服务编辑这些字段；宿主在每次请求时读取当前值，浏览器则跟随实时设置快照，因此保存后的更改无需重启插件即可生效。
- 任何失败（无可用路由、超时、截断、空输出）都会回退为原来的一行摘录。本插件绝不会让对话记录比未安装时更差。

## 成本与延迟

每个已结束的步骤会产生一次低成本调用。在官方 DeepSeek API 路由上，DeepSeek-V4.1-Flash 是付费模型；一次 40 步的运行最多可能发起 40 次摘要调用。默认预算以及输入与输出上限都是有意设定的。要减少开销，可调低 `maxCallsPerSession`、`maxCallsTotal` 或 `maxInputChars`，也可设置 `enabled: false`。

超过三小时的行不会回填，因此打开旧会话不会触发一大批调用。

客户端还会通过可配置的**滑动窗口**自行限速，默认每 10 分钟允许 60 次请求（见上文的 `rateLimit` 和 `rateWindowMs`）。当窗口额度用满时，该行会显示 `Summary paused`，并在 `rateRetryMs`（默认 60 秒）后重试；窗口滑动后会自动恢复。对限速设置的保存更改会被浏览器实时采用。宿主端返回的 `skipped` 应答（预算耗尽或已禁用）会在十分钟内抑制重试，因此某行反复滚入视野又滚出时，不会再次请求该端点。

另外，**Concurrency** 设置会限制同一时间处于进行中的摘要请求数。浏览器默认允许 3 个（`maxConcurrentRequests`），宿主端默认允许 2 次模型调用（`maxConcurrentCalls`）。额外的请求或模型调用会在先进先出队列中等待；相同文本会先按内容哈希去重，再占用名额。两项上限都能在 Settings 中实时更改，宿主端的 `GET /dsh-think-summary/status` 响应会报告当前值，以及进度字符上限和限速设置。

## 隐私与安全

- 推理文本**只会**发送给你所配置的提供商，默认即官方 DeepSeek API 路由（`deepseek-official` / `deepseek-flash`）。
- 摘要会缓存在本地 `~/.dsh/storages/think-summary-en/cache.json`。
- HTTP 端点（`/dsh-think-summary/*`）只接受回环连接；在 Harness 提供请求拒绝边界时会参考该边界进行校验；请求体上限为 512 KB；生成摘要必须使用 `POST`；同一时间最多执行 `maxConcurrentCalls` 次模型调用（默认 2 次）。
- 无遥测、无统计分析，除模型请求外不发起任何网络调用。

## 兼容性

- 面向 `web` 和 `desktop` profile 上的 Harness `^0.4.1-alpha.1`。该插件包可在 DeepSeek Harness `0.4.1-alpha.1` 中安装并启动，其客户端 bundle 由 Web 外壳提供。
- 使用 DSH 0.4.1 的 **Think Summary** 设置分区和 Plugins 页面上的 **Configure** 表单，并通过共享的 `configForms` 服务完成编辑、校验、保存、持久化到 profile 补丁以及宿主状态实时更新，无需重启。
- 遵循 DSH 0.4.1 的 Chat Node 契约：遮蔽后的 `assistant-step` 注册声明 `chat` locale 座位并遵循 `usePresentation` 的折叠回复策略；推理行通过 `useGroupAction` 注册到所在 Turn-process 的展开/折叠控制中；图片在 `renderSlot` 不可用时使用 `loadImage` 渲染；被中断的步骤会显示本地化的停止标记（回退为 `Stopped`）。
- 宿主摘要路由通过 Cordis `ctx.effect` 注册，并使用 WebServer 的 `auth: 'required'`，因此插件重载时会先释放旧路由再重新注册。
- 本插件会遮蔽内置的 `assistant-step` 渲染器。如果 Harness 的某个版本更改了节点契约，渲染可能失效；该渲染器外层包有错误边界，出错时会回退为纯文本。

## 局限

- **仅支持英文。** 摘要提示词要求根据英文推理轨迹生成英文进度说明；界面标签和文档也均为英文。
- **文件提及**（`@path`）目前在助手文本中按纯文本渲染。
- **历史记录不会完整回填**（3 小时窗口），以保持成本可预期。
- **缓存路径是启动时的配置。** 请在 `cordis.patch.yml` 中而不是设置页中修改 `cacheFile`；运行时字段无需重启即可实时更新。
- 工具调用仍由 Harness 自身渲染；本插件仅遮蔽 `assistant-step` 节点。

## 故障排查

| 现象 | 检查 |
| --- | --- |
| 完全看不到任何进度行 | 插件是否已启用？运行 `curl http://127.0.0.1:<port>/dsh-think-summary/status` 检查 |
| 该行显示 `Summary paused` | 悬停查看原因：速率窗口（等待窗口滑动）或预算（提高宿主端上限） |
| 摘要过早以 `…` 结尾 | 在 Settings 中调高 **Maximum summary characters**（`maxProgressChars`，默认 240） |
| 出现 `skipped: budget` | 调高 `maxCallsPerSession` / `maxCallsTotal` |
| 宿主日志中出现 `Summary output exceeded the maximum token limit` | 调高 `maxOutputTokens` 或调低 `maxInputChars` |
| 更新 Harness 后摘要停止生成 | 提交 issue，并附上 Harness 版本和控制台错误 |

## 开发

```bash
node --version                 # 推荐使用 Node 22 或 24
npm ci
node --check index.js
node --check client.js
npm test
npm pack --dry-run
```

宿主端部分是 Cordis 插件（`apply(ctx, config)`）；客户端部分是通过 `window.__ModuleLoader__.load` 注册的 ESM 模块。宿主端导出 Schemastery `Config` schema，其中的 volatile 字段支撑设置表单。CI 会在 Node 22 和 24 上执行依赖安装、语法检查、单元测试和打包检查。

## 许可证与致谢

本项目采用 MIT 许可证，详见 [LICENSE](LICENSE)。上游源码：[Drifter-yh/dsh-think-summary](https://github.com/Drifter-yh/dsh-think-summary)。第三方声明：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
