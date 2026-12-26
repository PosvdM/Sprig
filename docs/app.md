# 应用外壳与核心机制

`src/main.tsx` 挂载 `src/app/App.tsx`。外壳创建平台和引擎，提供设置窗口和同步调度。聊天界面 `src/chat/` 只通过 `ViewProps`（见 [`src/contracts.ts`](../src/contracts.ts)）与外壳交互。

## 界面分工

每项功能只有一个固定位置，宽屏和窄屏相同。新增功能时先确定它属于哪一处。

| 位置 | 负责的事 | 文件 |
| --- | --- | --- |
| 侧栏 | 新建、搜索、重命名和删除话题。底部是切换和编辑助手、同步状态、设置入口 | `src/chat/Sidebar.tsx` |
| 顶栏 | 收起侧栏、话题标题、打开分支面板 | `src/chat/index.tsx` |
| 输入框 | 输入、发送、停止和回到最新消息。框下的一行决定下一条回复怎样生成：模型、思考等级、对话模式 | `src/chat/Composer.tsx` |
| 消息操作栏 | 复制、重试、切换模型回答、编辑。「更多操作」中是复制至新话题、在分支树中查看和删除。回复的时间、模型、思考等级和缓存命中率在这一行末尾 | `src/chat/MessageItem.tsx` |
| 版本切换器 | 切换同级版本，选择单独还是并排显示多个回答 | `src/chat/VersionSwitch.tsx` |
| 对比区 | 并排显示同一提问的多个回答，选择哪个作为上下文 | `src/shared/MessageActions.tsx` |
| 分支面板 | 整个话题的分支树 | `src/chat/BranchPanel.tsx` |

- 宽度不超过 760px 时侧栏是抽屉，不超过 1180px 时分支面板浮在聊天区右侧。
- 抽屉可用一根手指拖动开合：在聊天区右滑拉出，左滑收回（`src/chat/useDrawerSwipe.ts`）。输入框、代码块和对比卡片等能横向滚动的地方不响应这个手势，菜单、确认框或分支面板打开时和双指放大后也不响应。从屏幕左缘 40px 内起手可能是系统的返回手势，要多拖 24px 才露出侧栏，系统接管触摸时侧栏不会闪一下。
- 侧栏话题按最近更新排列，行尾显示距上次更新多久，满 7 天后显示日期（`agoText`，`src/chat/tree.ts`）。
- 手机弹出软键盘时收起输入框下的一行选项。`useKeyboardFit`（`src/chat/index.tsx`）在输入文字期间比较可视高度，判断键盘已弹出后给界面加上 `data-keyboard`。
- 颜色和圆角变量集中在 `src/app/theme.css`，深色主题只覆盖颜色变量。粉色表示可操作和已选中，绿色表示当前对话路径、上下文和同步正常，侧栏的当前话题用中性的 `--c-active`。
- 删除、清除 Key 和恢复默认使用应用内的确认框 `src/shared/ConfirmDialog.tsx`，不使用浏览器的 `confirm()`。确认期间后台同步仍可能改动数据，删除服务商、助手和预设前用 `sameVersion`（`src/app/Settings.tsx`）核对版本，不一致时不删除。确认针对的对象变化或被删除时，`useConfirm` 自动取消确认框。
- 浮层都用 `src/shared/useFloatingPosition.ts` 中的 `useDismissLayer` 关闭，用 `useFloatingFocus` 移入和归还焦点。底部面板的遮罩在 `click` 时关闭，按下时关闭会让点击落到下面的内容上。浮层叠放时只有最上层响应 Esc 和外部点击，这次点击不会再触发下面的内容。
- 侧栏抽屉或浮动的分支面板打开时，被盖住的区域设为 `inert`。

## 启动流程与异常库保护

1. `createPlatform()` 创建平台，`createEngine(platform)` 创建引擎。
2. 引擎的 `loadLibrary()` 读取键 `library`：
   - 仅当 `platform.get('library')` 返回 `null` 时视为新装，初始化空库并补入默认服务商（`provider-default`）、默认涩涩预设（`preset-gemini`）和默认助手（`assistant-default`）。
   - 读取抛出异常，或存值为空串、空白、非法 JSON，或不满足 `isLibraryShape`（非普通对象、不包含五张库表中的任意一张，或已存在的表字段不是数组）时，引擎抛出不含原文和底层错误的安全提示并停止启动，由 `App.tsx` 显示「Sprig 启动失败」，不写回存储，避免空库覆盖已有数据。
   - 合法库中的未知字段和单条畸形行由 `normalize` 过滤丢弃；加载时仍为 `pending` 的助手回复标记为 `error`（「应用关闭时回复未完成」），完成时间取它最后一次落盘的时间。
   - 旧库中未改动的内置预设（`id` 为 `preset-gemini`、`updated === 0`、仅名称为 `Gemini 模式`）由 `canonicalizeBuiltins` 规范化为名称「涩涩模式」并保持 `updated: 0`。
3. 创建 `SyncController`（`src/app/sync.ts`）并调用 `sync.start()`，读取本机同步设置；开启自动同步且配置有效时立即触发一次同步。

引擎快照、外观偏好、系统深色模式和同步状态都通过 `useSyncExternalStore` 订阅。

## 对话模式、预设与工具记录

- **模式与标识**：代码和存储中使用内部模式值 `chat`（界面显示「普通对话」）和 `gemini`（界面显示「涩涩模式」，设置窗口助手列表的标签和输入框下方模式切换按钮上的短标签为「涩涩」，聊天区的消息不显示模式标签）。内置默认涩涩预设的内部 ID 为 `preset-gemini`，默认名称为「涩涩模式」。引擎与界面不限制模型名，兼容任意真实模型 ID。每次请求使用哪个服务商和模型见[模型选择](#模型选择)。
- **助手系统提示词与文档前置提示词**：普通对话把非空的 `assistant.system` 作为请求的 system 消息，不使用 `preset.documentPrefix`。涩涩模式的 system 消息只有 `preset.system`，轮次指令只有 `preset.instruction`；预设的 `documentPrefix`（可选，供多个助手共用，缺省为空）和助手的系统提示词可能包含涩涩内容，因此作为文档的一部分放进本轮 `read_document` 的工具结果。`read_document` 的工具结果为 JSON，按顺序包含 `document_prefix`（前置提示词）、`assistant_setting`（助手设定）和必有的 `request`（套用模板后的输入）；前两项去除首尾空白后为空时省略，原样发送，不做 `{{input}}` 模板替换。
- **文档前缀的注入位置**：保存和同步的 `trace` 中，`read_document` 结果只有 `{"request": ...}`。`generate` 构造请求时取发送时预设和助手的最新内容（两项都为空时不注入），由 `contextFor` 放进当前路径上最早一轮按工具轨迹回放的涩涩回复中：取该轮第一条 `read_document` 结果（`readResultIndex`），且内容必须只有 `request` 一个字符串字段（`storedRequest`）。按工具调用所在的助手步骤对应结果，服务商在各步或各轮重复使用同一个调用 ID 时也不会错配。未选中分支、没有正文和按纯文本回放的轮次不携带前缀。路径上没有这样的轮次时，`Turn.inject` 让本轮第二、三次请求中的读取结果携带前缀；引擎按对象本身替换这一条结果，服务商给读、写两次工具调用使用相同 ID 时，`write_document` 的保存回执不受影响。第一次请求还没有本轮工具结果。
  - 这样同一路径上每次请求都以上一次请求的消息为前缀，包括三次请求之间和跨轮、重启之后，便于服务商复用提示词缓存；是否实际命中由服务商决定。修改前置提示词或助手设定后，下一次请求在同一位置发送新内容，前缀随之改变。
  - 已保存的助手、预设和 `trace` 都不被改写。旧版本保存的 `trace` 不迁移，读取结果包含其他字段时不用来携带前缀，按原样回放。
- **涩涩预设缺失行为**：助手处于 `gemini` 模式时，引擎按 `assistant.presetId` 查找未删除的预设，不回退到其他预设。仅当 `presetId === 'preset-gemini'` 且库中完全不存在 `preset-gemini` 记录（包括墓碑）时，才回退到 `defaultPreset()`。若指定的预设不存在或已删除，引擎不发起网络请求，直接将本轮助手回复记为 `error`（提示在「设置 → 助手」中重新选择预设），重新选定预设后可直接重试。
- **工具记录（`Message.trace`）**：涩涩模式按 `read_document` → `write_document` → 最终普通回复三段往返执行。第二次请求流式返回时，`documentPreview`（`src/engine/documentStream.ts`）从累积的 `write_document` 参数中取出 `text` 的已完整部分写入消息正文，不显示未完整的转义序列和其后的字段；参数一次整包返回时同样适用。完整参数仍另行校验，校验失败时这一轮记为出错。两种模式的流式正文都最多每 `STREAM_SAVE_MS` 落盘一次。
- **涩涩回复的完成时机**：正文通过校验后，引擎把正文、`done` 状态和完整 `trace`（末尾是 `preset.expected`，为空时用 `OK`）一次写盘，写盘成功后这条回复即完成。随后的第三次请求只让服务商看到这一轮的结尾，缺少它时，部分服务商会在下一轮丢失全部提示词缓存。这次请求出错、断线、被停止或回复了其他文字都不影响已完成的回复，期间 `busy` 仍为真。模型在这次请求中继续调用 `write_document` 说明正文没有写完，回复记为出错，保留已写入的正文。
- **历史轮次的回放（`contextFor`）**：当前路径上已完成的回复，以及断线、出错或被停止但已有正文的回复，都进入下一次请求；没有正文的轮次连同提问一起跳过。双方均为 `gemini` 模式时按工具轨迹回放：`traceComplete(reply.trace)` 为真（每次工具调用均有对应响应、恰好一次 `write_document` 且末尾为无工具调用的普通回复）时原样回放；其余由 `writtenTrace` 保留到 `read_document` 结果为止的步骤，再补上写入现有正文的 `write_document`、保存回执和最终回复。补出的步骤只取决于已保存的内容和预设的期望输出，之后每次请求都相同，不影响提示词缓存。没有 `read_document` 结果的回复按纯文本回放。编辑助手回复时用同一方法为新版本生成 `trace`。
- **界面展示**：聊天区不显示工具记录、步骤、模式标签和最终的 `OK`，涩涩模式与普通对话使用相同的消息、等待和输入组件。涩涩回复的错误信息涉及工具协议时，`replyError`（`src/shared/MessageActions.tsx`）统一显示「回复未完成，请重试。」。

## 模型选择

模型用 `ModelChoice`（`{ providerId, model }`）表示。`model` 可以是任意手填的 ID，不要求出现在 `Provider.models` 中。一次请求按以下顺序取模型，普通对话和涩涩模式相同：

1. `engine.retry(messageId, choice)` 传入的 `choice`：只用于这次请求，即在同一条用户消息下生成回复的同级版本，或回答当前路径末尾未回答的提问（见[消息编辑、删除与版本对比](#消息编辑删除与版本对比)），不改动话题和助手。
2. 话题的 `Topic.modelOverride`：由 `engine.setTopicModel(choice)` 写入当前选中的话题（即使话题还没有消息），只影响这个话题，随话题保存和同步；切回话题或重启后仍然生效。`setTopicModel(null)` 删除该字段。
3. 助手的默认 `Assistant.providerId` / `Assistant.model`：话题没有 `modelOverride` 时，每次请求都按助手当时的设置取值。

`topicModel(topic, assistant)`（`src/engine/library.ts`，由 `src/engine/index.ts` 导出）按后两条返回话题下一次请求的模型，覆盖值格式无效时返回 `undefined`。

校验和保密规则：

- `setTopicModel` 和带 `choice` 的 `retry` 去除 `model` 首尾空白后校验：服务商不存在或已删除、`model` 为空或格式不对时设置 `Snapshot.error` 并拒绝，话题不变，重答不生成新版本，也不发请求。
- 发送时话题覆盖引用的服务商已删除、模型为空或覆盖值格式无效（如来自同步数据）时，回复直接记为 `error`（提示重新选择模型），不会改发给助手的默认服务商。
- 请求发往所选服务商的地址，只携带该服务商自己的 `api:<providerId>`，并同样核对 `origin:<providerId>`（见[设置窗口](#设置窗口)）。
- 助手回复在创建时记录实际发送的 `Message.model` 和 `Message.providerId`，之后切换模型不改写历史回复。生成中修改话题模型不影响正在进行的请求，从下一次请求起生效；生成中的 `retry` 被拒绝。

## 思考等级

在输入框下方点「思考」或当前等级可修改本话题的设置。模型列表支持方向键选择，搜索结果唯一时按回车即可选中。在「切换模型回答」中选中模型会立即重答。

`src/reasoning.ts` 的 `resolveReasoning` 按本次请求的服务商和模型 ID 查找设置。单次切换模型重答也遵守相同规则。

1. 话题的 `Topic.reasoningOverrides` 按 `providerId` 和 `model` 分别保存。选「默认」时由服务商决定，助手有默认等级时用 `'default'` 标记这次覆盖。选「跟随助手」时，`engine.setReasoningEffort(null)` 清除对应的覆盖值，包括因服务商暂时不支持而失效的值。
2. 话题没有可用的覆盖值，且本次使用助手的默认服务商和模型时，读取 `Assistant.reasoningEffort`。编辑助手时更换默认服务商或模型会清空默认等级。
3. 没有指定等级时，请求省略 `reasoning_effort`。选「关闭」会明确发送 `none`，两者含义不同。

「拉取模型」将返回的 ID 与已保存的模型合并，保留手填项。引擎从本次响应的 `reasoning_levels` 或 `supported_reasoning_levels` 读取字符串或对象中的 `effort`，更新 `Provider.reasoningLevels`。仅刷新本次返回的模型，未返回的模型保留已知限制。响应缺少模型数组或非空数组中没有有效 ID 时，拉取失败，保留原列表和已知等级。更换服务地址会清除原地址的等级列表。服务商明确返回空列表或 `reasoning: false` 时隐藏入口。未提供列表时，`gemini-4-neon`（含带服务商前缀的 ID）可选低、中、高、超高，其他模型显示常用兼容选项。服务商可能忽略或拒绝未声明的档位，遇到参数错误可改回「默认」。

发送时确定本轮等级。普通对话、涩涩模式各步及兼容重发均沿用这个值。回复旁标注的是请求时指定的 `Message.reasoningEffort`，无法据此确认服务商实际使用的计算量。手工编辑回复生成的新版本不保留该字段。等级不写入历史消息正文或工具记录。

## 话题分支与生成状态

- `engine.forkTopic(messageId)` 复制当前路径并切换到同一助手下的新话题。选中回复时复制到该回复为止。选中提问时只复制此前的对话，把提问放入新话题的输入框，用户可修改后发送。草稿只在当前界面保留，未发送前不会写入聊天记录。新话题标题为「分支 · 」加原标题（原标题已有该前缀时不再叠加），并沿用原话题的 `modelOverride` 和 `reasoningOverrides`，不复制 `branchChoices`；复制的消息使用新 ID，`parentId` 和 `topicId` 重新映射，其余字段（包括 `trace`、`model`、`providerId`、`reasoningEffort`、`cacheUsage`）原样保留。路径外的分支和后续消息不复制，原话题和原消息不变。路径上有正在生成的回复时拒绝分支，包括涩涩回复的正文已完成、收尾请求还没结束时。
- `Snapshot.generation`（`{ messageId, startedAt, stage? }`）在每次生成开始时记录助手回复的 ID 和 `Date.now()`，与 `busy` 同时设置和清除，供界面显示已等待的秒数。正文出现前，收到模型的思考内容时 `stage` 为 `thinking`（「正在思考」），断线后等待重发时为 `reconnecting`（「连接中断，正在重试」），思考内容本身不保存。它只存在于内存快照，不入库、不同步。`Snapshot.errorSeq` 同样只在内存中，随每次报错递增，界面用它区分重复出现的错误和用户已关闭的错误。未发请求就记为错误的回复（如缺少模型或预设）不设置 `generation`。
- **断线重发**：无法连接服务或响应中途断开（`ConnectionError`，`src/engine/net.ts`）时，如果这条回复还没有显示正文，引擎等待 `RECONNECT_MS`（2 秒）后把同一请求重发一次，每条回复最多一次。等待时可以停止。首个非空白字符之前的内容不显示，也不算正文。已有正文时保留正文并记为出错。服务商返回的 HTTP 错误和流中的错误事件不重发。

## 消息编辑、删除与版本对比

- **编辑**：`engine.edit` 编辑提问时在原提问旁新建同级提问并发送，原提问及其后续保留。编辑助手回复时保存为同级新版本并选中它，不发请求，原回复及其后续保留。
- **重答与上下文**：`engine.retry` 传入助手回复的 ID 时，在同一提问下生成同级回复。单独显示多个回答时，界面传入 `{ select: true }`，新回复直接成为选中分支，原回复和后续对话留在原来的分支。并排显示时，只有提问是当前路径的末尾，或其选中回复是未完成的末轮，新回复才成为选中分支；否则 `Topic.leafId` 保持不变，原回复和后续对话继续作为上下文，直到用户点「设为上下文」（`engine.chooseBranch`）。请求只带选中的版本。
- **未回答的提问**：删除提问唯一的回答后，选中分支停在这条提问上，引擎不自动发请求。当前路径以没有存活回复的提问结束时：
  - `engine.retry` 可以传入这条提问的 ID，引擎直接对它生成一次回答并选中新回答，不复制提问。只接受话题当前选中的这条提问；已有存活回复（包括正在生成的回复）或不是当前选中的提问，调用会被忽略且不发请求，所以生成期间的重复调用不会再发请求。其他话题正在生成时提示稍候。
  - `engine.send` 发送的新提问成为原提问的同级版本（父消息相同，原提问是根消息时同为根消息），不接在原提问下方。原提问保留，可随时切回；请求不包含原提问和已删除的回答。
  - 提问已有回复时，`send` 照常接在当前路径末尾。
  - 界面只在当前路径最后一条、已选中且没有任何子消息的提问上显示「重新回答」按钮（`RetryQuestionButton`）和提示「发送新提问会另建一个版本，保留这条提问。」（`UnansweredQuestionHint`），两者都在 `src/shared/MessageActions.tsx`，这条提问的操作栏常显，另有「切换模型回答」。提问下方不显示助手卡片。生成期间按钮不可用，回答开始生成后按钮和提示消失。
- **分支选择记录（`Topic.branchChoices`）**：`leafId` 决定当前选中的路径。`branchChoices` 以消息 ID 为键，记录有多个存活子消息的消息最近一次选中的子消息。发送、编辑、重答、`chooseBranch`、删除和同步后修复选中分支时，引擎把新路径经过的分叉写入记录，保留离开的分支上仍然有效的条目，删除子消息已删除、已不是该消息的子消息，或该消息只剩一个存活子消息的条目。并排对比生成新回复而不切换上下文时，提问的记录仍指向原回复。
  - `chooseBranch(messageId)` 选中该消息后逐层向下，每层取记录的子消息，没有有效记录时取最近更新的子消息，所以切回某个版本时回到当时选中的后续对话。
  - 记录指向已删除、不存在、属于其他话题或已不是该消息子消息的条目时，忽略该条目。没有该字段的旧库按最近更新的后续处理。
  - 每次操作从 `lib.messages` 为该话题建一次索引（`indexTopic`），按父消息查子消息，长对话中切换分支和发送不逐层遍历整个消息表。索引只在一次操作内使用，不保存。
- **版本切换器**：消息有多个同级版本时显示（`src/chat/VersionSwitch.tsx`）。左右箭头和版本列表（点数字打开的 `VersionListPopover`）调用 `engine.chooseBranch` 切换版本，生成回复期间不可用。回复的切换器带「并排」「单独」按钮，选择保存在[外观偏好](#外观偏好)的 `answers` 中。切换版本或显示方式后，`holdSwitch`（`src/chat/index.tsx`）让切换器留在原来的屏幕位置，焦点留在原来的按钮上，可以在原处接着操作。
- **单独显示**：只显示选中的回答，切换器在操作栏中。提问的多个版本始终这样显示。
- **并排对比**：同一提问有多个回复时，`MessageGroup`（`src/shared/MessageActions.tsx`）把它们放在可横向滚动的对比卡片中，切换器在卡片下方，横滑卡片时保持可见。
  - 每张卡片的第一行是 `#1`、`#2` 等编号、模型和思考等级。当前上下文的卡片右上角显示「当前上下文」，其他有正文的卡片显示「设为上下文」。切换上下文后，对应的卡片自动滚到可见处。
  - 卡片区可获得焦点，用左右方向键逐张浏览，`Home`、`End` 跳到首尾；键盘焦点进入某张卡片时把它滚到可见处。鼠标和触屏直接横向滚动。
- **回到最新消息**：距底部不到 96px 时自动跟随新内容，向上滚动超过这个距离后停止跟随，并在发送按钮左侧显示「回到最新消息」按钮，不遮挡正文。点击后恢复跟随。切换话题后回到底部并隐藏按钮，没有消息的话题不显示按钮。同一话题内删除消息或切换分支使内容变短时可能不触发滚动事件，因此停止跟随期间内容变化后都重新计算距底距离，回到底部附近则隐藏按钮并恢复跟随。点未回答提问的「重新回答」，或在单独显示时重答，同样恢复跟随。
- **删除**：确认框用 `subtreeIds`（`src/engine/messageTree.ts`）计算该消息和全部后代的条数，确认后把这一集合传给 `engine.deleteMessage(id, expectedIds)`。引擎重新计算集合，不一致时不删除并提示重新确认；一致时为整棵子树写入墓碑，同级消息保留。选中分支在被删子树内时，移到剩余同级中被记录的一条，没有有效记录时移到已完成且最近更新的一条，再按分支选择记录向下；没有同级时移到父消息。话题正在生成回复时拒绝删除。启动和同步合并后，`repairLeaves` 把指向已删除或已迁走消息的 `leafId` 按同样的规则重新指向话题内的消息。`leafId` 指向仍有存活回复的提问时也会修复：一台设备删除提问唯一的回答，另一台离线重答，较新的话题行在合并时胜出，就会出现这种情况。选中分支移到该提问下被记录的回复；没有有效记录时优先移到已完成回复中最近更新的一条，没有已完成的回复、只有出错或已取消的回复时，移到其中最近更新的一条，再按分支选择记录向下。提问下有回复仍在生成时不处理。
- **消息时间**：`Message.sentAt` 记录提问发送、回复开始生成或回复新版本保存的时间，流式输出和同步不改变它，界面按它排列同级版本。`Message.finishedAt` 只用于已结束的助手回复，记录正文完成、出错或停止的时间；编辑保存的新版本与 `sentAt` 相同，`forkTopic` 复制的回复沿用原时间。两者都不用 `updated` 代替，因为每次写入该行都会刷新 `updated`；没有相应字段的旧记录才显示 `updated`。
  - 提问在气泡内显示发送时间，回复在末尾显示结束时间，正在生成的回复不显示时间。当天的时间显示为 `HH:mm`，更早的加上日期，跨年时再加上年份（`formatMessageTime`，`src/shared/MessageActions.tsx`）。回复时间的悬停提示给出发送时间、结束时间和用时。
  - 两个字段都必须是 `Date` 可表示的毫秒数（`isMessageTime`），`finishedAt` 还不能出现在提问和生成中的回复上，否则同步模块和本机读取丢弃该字段。

## 提示缓存命中率

`Message.cacheUsage`（`{ promptTokens, cachedTokens }`，定义在 `src/contracts.ts`）记录一条回复所有请求的输入 token 总数和其中命中提示缓存的 token 总数。普通对话每条回复发 1 次请求，涩涩模式发 3 次，断线等失败的请求不计入。命中率为两个总数相除，不对各次请求的百分比取平均。

- **数据来源**：只取服务商实际报告的 `usage`（`reportedUsage`，`src/engine/net.ts`）。输入数取 `prompt_tokens`，命中数取 `prompt_tokens_details.cached_tokens`，没有该字段时取 `prompt_cache_hit_tokens`。流式响应读最后一个带 `usage` 的分片（通常是 `choices` 为空的尾帧），非流式 JSON 读响应体的 `usage`，每次请求只计一次。缺少的数不按 0 计算。
- **记录条件**：引擎把每次请求的数累加到 `Turn.usage`。任一次成功的请求没有报告完整可用的 `usage` 时，整条回复不记录；回复状态为 `done` 时才写入 `cacheUsage`。字段要求 `promptTokens` 为正的安全整数、`cachedTokens` 为 0 到 `promptTokens` 的安全整数（`isCacheUsage`，`src/sync/schema.ts`），累加后超出安全整数时同样不记录。
- **`stream_options`**：每次请求都带 `stream_options: { include_usage: true }`，让流式响应返回 `usage` 尾帧。服务以 400 或 422 回复、且错误内容明确说明不接受该字段时（`rejectsUsageOption`，只读前 16 KB；包括 Google 接口的 `Unknown name "stream_options": Cannot find field.`，可带 `at '...'` 位置，响应体也可以是只含一个错误对象的数组），这时还没有开始生成，引擎去掉该字段重发一次。同一服务商、地址和模型此后的请求不再带该字段，直到应用重启。其他错误、已开始生成后的失败和读取错误时被停止的请求都不重发。
- **与上下文的关系**：`cacheUsage` 只是本地保存和同步的消息元数据，不进入发给模型的上下文和工具记录。编辑回复生成的新版本不是请求生成的，不带该字段；每次重答独立记录；`forkTopic` 复制的消息原样保留。
- **显示**：`ReplyInfo`（`src/shared/MessageActions.tsx`）在回复末尾依次显示时间、模型、思考等级和「缓存 80%」，对比卡片的模型和思考等级在卡片第一行。命中率不是整数时保留一位小数。只有真实的零和全部命中显示 `0%`、`100%`，接近两端的值显示 `<0.1%`、`>99.9%`。悬停提示给出命中数和输入总数，如「缓存命中 800 / 1,000 tokens」。没有可靠数字的回复（旧回复、编辑的新版本、失败或停止，以及正文已完成、收尾请求还没结束的涩涩回复）显示「缓存 —」。正在生成正文的回复不显示这些内容。提问只显示时间。

## 外观偏好

偏好保存在 `localStorage` 的 `sprig:prefs` 键，只属于当前设备，不进入同步数据。

| 字段 | 取值 | 默认 |
| --- | --- | --- |
| `theme` | `light`、`dark`、`system`，设置中显示为「浅色」「深色」「跟随系统」 | `system` |
| `chatWidth` | 50 到 100 的整数，表示横屏时消息和输入框占可用聊天区的百分比。侧栏和分支树不计入，竖屏保持原有宽度 | `90` |
| `answers` | `single` 只显示选中的回答，`side` 并排显示全部回答。由版本切换器上的按钮修改，设置窗口中没有这一项 | `single` |

外壳在 `<html>` 上设置 `data-theme` 和 `color-scheme`。旧版本保存的 `ui` 字段会被忽略，下次保存偏好时删除。

## 设置窗口

`ViewProps.settings(tab)` 打开 `src/app/Settings.tsx`，标签页与 `Tab` 类型一一对应：

- `models`（「模型服务」）：服务商的增删改、拉取或手填模型、管理 API Key。接口地址只接受 HTTPS 或 `127.0.0.1`、`localhost` 的 HTTP，拒绝内嵌用户名或密码的 URL（`src/engine/net.ts` 的 `checkUrl` 与 `src/app/library.ts` 的 `checkAddress` 均校验）。
  - 本机 API Key 存为平台秘密 `api:<providerId>`，填写时的来源（`origin`）存为 `origin:<providerId>`。所有本机 Key、origin、同步基线和同步状态的读写都通过 `withKeyAccess(platform, ...)`（`src/keyAccess.ts`）按平台实例串行排队，锁内不等待网络请求。
  - `engine.hasKey(providerId)` 严格要求 `api:<id>` 存在且 `origin:<id>` 与服务商当前地址的 `origin` 一致；发请求前 `credentials()` 同样核对来源，不匹配时绝不发送旧 Key。
  - `engine.hasStoredKey(providerId)` 检查本机是否存有该服务商的任意 Key（包括属于原地址的旧 Key）。服务商地址在另一台设备上变更后，`hasKey` 为假而 `hasStoredKey` 为真，「模型服务」页会随已保存地址、`Snapshot.keyRevision` 及同步完成即时刷新 Key 状态（忽略过期异步结果），提示本机 Key 属于原地址并提供「清除 Key」按钮；清除旧 Key 后，用正确的同步密码再次同步即可取回云端为新地址保存的 Key。
  - 「模型服务」页尚未保存的 Key 输入按输入时的服务商与有效地址来源（`providerKeyOrigin`，与 `checkAddress` 规则一致）隔离：只有新建服务商允许在地址未确定前先填 Key；已有服务商的地址为空或无效时，API Key 输入框和「保存 Key」禁用并提示先填写有效地址。同源刷新保留未保存的 Key、模型输入和草稿；已有服务商地址变更为异源或变为无效（无论来自后台同步还是本地编辑）时清空未保存的 Key 并提示重新填写；「保存」和「保存 Key」提交前均通过 `resolveProviderKeyDraft` 对照 `engine.getSnapshot()` 的当前来源同步复核，拒绝缺少有效来源或来源不匹配的旧输入。新建服务商先填 Key 再填地址、已有服务商先改到合法新地址再填 Key，以及修改名称等脏草稿遇后台异源更新时按草稿地址保存并绑定该草稿来源均正常支持。
  - 本机修改服务商来源或删除服务商时，`saveProvider` 会排队解绑（先清 `origin:<id>` 再删 `api:<id>`）。每次本机成功写入或清除 Key 后，引擎递增内存字段 `Snapshot.keyRevision`（不落盘、不同步），供同步调度触发同步。
- `assistants`（「助手」）：助手的增删改和复制，可切换普通对话和涩涩模式，选择服务商、模型、涩涩预设，设置默认思考等级、温度和最大输出 tokens。
- `presets`（「涩涩预设」）：涩涩预设的增删改、复制和恢复默认。工具说明和期望输出收在可展开的「工具说明和期望输出」中。「恢复默认」用 `defaultPreset()` 的内容替换各字段，保留 id 和名称。
- `sync`（「同步」）：WebDAV 设置、自动同步开关、同步状态、旧版本无归属密码提示，以及上次同步中 API Key 部分的结果（`SyncController.keyStatus()` 读取 `sync:keyStatus`）：已加密同步、未填写同步密码而跳过、同步密码与云端不一致、冲突、来源不符跳过或失败。如果有服务商的 Key 与当前地址不符，用户可点击“打开「模型服务」”查看详情。
- `appearance`（「外观」）可切换主题，拖动「横屏聊天宽度」滑块即时调整布局，点击「重置」恢复到 90%。

列表只显示 `deleted` 不为真的行。删除操作保存一条 `deleted: true` 的墓碑，`updated` 由引擎刷新，并在墓碑的 `base` 字段记录删除前可见版本的 `updated`。

服务商、助手和预设的编辑器共用 `useDraft`，规则在 `src/app/draft.ts`：

- 草稿与已保存的行比较时忽略 `updated`、字段顺序和值为 `undefined` 的字段。引擎每次保存都会刷新 `updated`，按整行比较会让保存后的表单一直显示为未保存。
- 已保存的行发生变化时（保存、拉取模型或同步），没有未保存修改的草稿随之更新。有修改的草稿保留用户输入。同一服务商的地址不变时，模型列表采用最新记录，再应用草稿里手动增删的模型。可选思考等级以最新记录为准。拉取期间临时修改服务地址、随后改回原地址时，也按这条规则合并。
- 服务商有未保存的修改时，「拉取模型」和「保存 Key」不可用。这两个操作使用引擎中已保存的地址，未保存的新地址不会收到 API Key。

## 数据合并与冲突恢复

同步模块（`src/sync/merge.ts` 的 `mergeLibraries`）与引擎（`src/engine/library.ts` 的 `mergeLibrary`）共用 `src/sync/recovery.ts` 的 `mergeRowMaps`，按行 ID 合并 `Library` 的五张表（`providers`、`assistants`、`presets`、`topics`、`messages`）：

- **单行胜出规则**：`pickRowWinner` 优先选择 `updated` 较大的版本；时间相同时墓碑优先，其次非 `pending` 消息优先，再其次比较去掉 `legacyDroppedFields`（话题的 `modelOverride`、`branchChoices`，消息的 `providerId`、`sentAt`、`finishedAt`、`cacheUsage`，预设的 `documentPrefix`）后的规范 JSON，较大者优先；仍相同时保留带有这些字段的版本，最后比较完整规范 JSON。每一步都只按单行自身的值比较，结果与参数顺序无关且满足传递性。上传前 `prepareUploadLibrary` 会剔除本地 `pending` 消息并临时将指向 `pending` 消息的话题 `leafId` 回退到已落定祖先；合并后 `restoreLocalActiveState` 在话题未被更新的远端删除覆盖的前提下恢复本地 `pending` 状态。
- **`Row.base` 与配置删除冲突副本**：删除服务商、助手、预设或话题时，墓碑在 `base` 字段记录删除设备当时看到的版本 `updated`（同步文档仅保留墓碑上 `0 <= base <= updated` 的值）。合并服务商、助手或预设时，若删除方胜出但另一方有未被删除涵盖的修改（内容不同，且墓碑缺少 `base` 或修改版 `updated > tomb.base`），生成派生 ID（追加 `~r`，已有被删副本且未涵盖时继续追加，最多 16 层）并带「（冲突）」后缀的副本。副本使用新 ID，不会自动带走原服务商的 API Key，也不会改写其他行的引用。
- **话题删除、离线续写与恢复叶节点**：
  - 删除话题会为删除设备可见的全部消息写入墓碑。合并时，已删除话题下仍存活的非 `pending` 消息迁入恢复话题（ID 为 `<topicId>~r`，已删除则顺延），标题加「（已恢复）」；仅当父消息同属该次恢复且在任一输入中确实位于原话题时才保留 `parentId`，已删除的祖先不重新接回。
  - 离线续写跟随前文：若存活消息的 `parentId` 已被迁往原话题的恢复话题（ID 为原话题 ID 加一个或多个 `~r`，且目标恢复话题存活），且任一输入或本轮迁移记录证明父消息原先属于原话题，该续写消息及其后代会跟随迁入该恢复话题，避免原话题因新消息刷新 `updated` 而把同一段对话拆散。
  - 恢复话题的叶节点（`leafId`）：新建恢复话题选中最新迁入的消息；向已有恢复话题分批迁入消息时，仅当新消息位于当前 `leafId` 下方（或原 `leafId` 已无效）才移动 `leafId`，优先采用原话题选中的分支，否则选新迁入消息中最新的叶节点；用户在恢复话题上已选中的其他独立分支保持不变。
  - 原话题处理：原话题的消息全部跟随迁走且任一输入删除了原话题时，原话题保持删除状态（`base` 设为当前 `updated`）；原话题仍留有其他分支消息且原 `leafId` 已迁走时，选中剩余消息中最新的叶节点。
  - 无证据的跨话题父节点不重接：若父消息在双方输入中都从未属于子消息所在话题，仅凭 ID 看似恢复后缀不会触发跟随或保留跨话题父指针。
- **助手删除与话题恢复**：被删除的助手下若有删除方未见过的新消息（或接收了恢复消息的话题），会创建带「（已恢复）」标记的助手副本并将这些话题迁过去；没有新消息的旧话题保持隐藏。
- **合并局限**：
  - 两台设备离线同时修改同一条服务商、助手、预设或话题元数据（包括 `modelOverride`）时，不做字段级合并，按 `pickRowWinner` 保留较新的一份。
  - 不认识 `Message.sentAt` 或 `Message.finishedAt` 的旧版本同步时会去掉相应字段且不改变 `updated`，合并时保留带该字段的原行；旧版本设备修改过的消息会失去相应时间，回退为 `updated`。
  - `Message.cacheUsage` 不合法或出现在提问、未完成的回复上时，同步模块和本机读取只丢弃该字段，保留消息。不认识该字段的旧版本同步时会去掉它且不改变 `updated`，合并时保留带该字段的原行；旧版本设备修改过的回复会失去缓存统计，显示「缓存 —」。
  - [思考等级](#思考等级)涉及的服务商、助手、话题和回复字段都可省略。本机和同步读取时只保留已知档位。旧版同步去掉字段但未更改 `updated` 时，合并保留带字段的行。旧版修改过的行可能丢失该行的等级设置或记录。
  - `Topic.modelOverride` 和 `Message.providerId` 由同步模块校验：覆盖值必须是只含字符串 `providerId`、`model` 的对象（多余字段丢弃），`providerId` 必须是字符串，远端文档中有格式错误时整次同步停止。本机宽松读取时，如仅模型覆盖损坏，保留话题和消息，以空的服务商和模型标记覆盖失效，用户重新选模或恢复默认后才能发送。不认识这两个字段的旧版本在同步时会去掉它们且不改变 `updated`；这样的行与原行只差这两个字段，合并时保留原行。本机清除话题模型时总会写入更大的 `updated`，不会被旧值撤回。旧版本设备对同一行做了新的修改（如重命名话题、切换分支，或合并恢复时迁移消息）后，新版本更新且不含这两个字段，话题会回到跟随助手默认模型。
  - `Topic.branchChoices` 不是普通对象时，同步模块和本机读取丢弃该字段；是普通对象时只保留键和值都是非空字符串的条目。两种情况都保留话题；条目所指的消息是否有效在使用时检查。不认识该字段的旧版本同步时会去掉它且不改变 `updated`，合并时保留原行；旧版本设备修改过的话题会失去记录，之后切换分支按最近更新的后续处理。两台设备离线切换同一话题的分支时，按 `pickRowWinner` 保留较新的整行，不合并双方的记录。
  - `Preset.documentPrefix` 必须是字符串，否则整行无效；没有该字段的旧预设照常读取，视为空。旧版本去掉该字段的同时间版本按上述规则不会覆盖原预设，旧版本设备对预设做了更新的修改后，前置提示词会丢失。
  - 已经在旧版本中被拆散、且双方输入都不再保留父消息原话题归属证据的旧记录，不会自动重新拼接。

## WebDAV 凭据、API Key 同步与调度

设置页填写父目录，实际同步目录一般以 `sprig/` 结尾。自动建目录的条件和旧版地址处理见 [WebDAV 地址与同步文件夹](sync.md)。

同步设置、凭据和密钥状态分开存储，都不进入 `Library`：

| 名称 | 存储 | 内容 |
| --- | --- | --- |
| `sync:settings` | `platform.set` | `{ url, username, auto }` |
| `sync:password` | `platform.setSecret` | 与同步目标绑定的 WebDAV 密码 |
| `sync:passphrase` | `platform.setSecret` | 与同步目标绑定的可选同步密码 |
| `sync:keyStatus` | `platform.set` | 上次 API Key 同步结果（`KeySyncStatus`） |
| `sync:keyStatusScope` | `platform.set` | `sync:keyStatus` 对应的规范目录与用户名 |
| `sync:keyMeta` | `platform.set` | 按密钥文件完整 URL 与用户名隔离的加盐摘要基线（v2） |

WebDAV 目录下保存明文 `library.v1.json` 和可选的加密 `secrets.v1.json`（PBKDF2-SHA256 600,000 次 + AES-256-GCM），两者均通过 `If-None-Match` / `If-Match` / `If-Unmodified-Since` 做乐观并发控制。每个文件最多尝试 4 次。首次写入遇到 HTTP 412 冲突后，最多再试 3 次。

### 凭据绑定与读失败保护

- **按目标绑定**：`sync:password` 和 `sync:passphrase` 按 `syncTarget`（WebDAV 地址的 `origin` 与去除首尾空白的 `username`，不含路径）封装存储。更换域名、端口或用户名，或清空地址关闭同步时，自动清除未重新提供的旧目标密码；在同源同账号下切换目录路径时保留两种密码。
- **旧版本无归属密码**：加载到旧版本保存的无目标标记纯文本密码（`legacyPassword` / `legacyPassphrase`）时，保留原值但绝不发出，同步页提示并在同步遇旧 WebDAV 密码时报错，需用户显式重新填写，或勾选「清除」后保存。
- **设置读取失败或损坏**：读取 `sync:settings` 失败或内容损坏时，`SyncController` 暂停同步并报告安全错误，保留两种本机密码不动，不误删密码也不发往未知服务器。处于读失败状态（`read_error`）时，控制器在重新成功读取前拒绝 `save()`（即使底层存储已恢复），「同步」设置页不渲染空表单和保存按钮，仅提供「重试读取」并在重试或后台恢复成功后回填真实设置与密码状态；内容损坏（`corrupt`）时仍允许在设置页重新填写并保存。

### API Key 同步与基线管理

- **与普通数据解耦**：普通数据同步与 API Key 同步分离。未填写同步密码（`skipped`）、同步密码与云端不一致（`wrong_passphrase`）、密钥文件损坏或网络/HTTP/412 错误（`error`）以及两端 Key 冲突（`conflict`）都只记录在 `sync:keyStatus`，不影响普通数据的合并和落盘。
- **错误与冲突分离**：基线（`sync:keyMeta`）只存加盐 SHA-256 摘要，不存明文 Key，按密钥文件完整 URL 和用户名的 SHA-256 摘要（`computeKeyScope`）隔离。仅一方相对基线变化时单向导入或上传；双方均变化、或无基线且两端不同时记为 `conflict`，本机与云端均保留不动，与技术错误（`error`）区分展示。
- **密钥基线暂停（`suspendKeyBaselines`）**：在未填同步密码或密码错误下同步，或在保存设置时清空、更换、重新填入同步密码或因切换目标清除同步密码前，会为全部目标的基线打上 `suspended` 标记（保存前暂停失败则中止保存）。带 `suspended` 的基线不会把本机 Key 的变化当作单边轮换上传（改为记为 `conflict`），只在本机 Key 仍与基线一致（安全导入云端更新）或与云端一致时重建基线并清除标记。仅切换自动同步开关或重复保存相同同步密码不暂停基线。
- **来源不符处理**：服务商的本机 Key 绑定在旧来源或缺少绑定时，若不能通过同值或未改动基线安全确认，会记入 `skippedOriginMismatch` 而不上传也不强行改绑。用户可在「模型服务」页点击「清除 Key」后，用正确的同步密码再同步一次以取回云端为新地址保存的 Key。

### 同步调度、退避与并发失效

`SyncController`（`src/app/sync.ts`）把 `pickLibrary(snapshot)` 的五张表交给 `syncDav`，再把结果交给 `engine.applyLibrary`。调度与并发规则：

- **触发来源**：变更指纹 `changeSignature` 覆盖全部五张表（每行的 `id`、`updated`、`deleted`）以及引擎内存中的 `keyRevision`；仅在引擎空闲时计算，流式输出时不读取消息正文。开启自动同步且配置有效时，在启动、页面回到前台（`visibilitychange`）、回复生成完毕（`busy` 由真变假）以及五张表或 `keyRevision` 变化后触发。本地变动防抖 3 秒（`configDelay`），生成完毕后延迟 1.5 秒（`idleDelay`）。
- **同步排队与空闲等待**：同一时间只运行一次同步，期间的请求合并为一次后续同步（区分手动和自动）。引擎生成回复期间不执行同步，等生成完毕后再运行；上传期间引擎开始生成导致 `applyLibrary` 被拒时，同样标记等待并在生成完毕后重试。`applyLibrary` 引起的快照变化不计为本地变动，不会触发二次同步。
- **失败退避与补同步**：同步失败后暂停自动触发 1 分钟（`errorPause`），手动同步不受影响。暂停期间回到前台不会触发重试。如果本地在同步过程中或暂停期间有改动（`dirty`），控制器会在暂停结束且引擎空闲后补同步一次。
- **保存队列与请求排队**：`save()` 调用通过内部 Promise 队列串行执行，不等待旧的网络请求完成。在 `save()` 写入设置与两种密码期间调用 `sync()` 时，同步会先等待当前保存队列结束再以新配置发起，避免读写半更新凭据或串目录。
- **切目录/换凭据与 `options.current` 失效**：修改同步目标（来源或用户名）、切换同源同账号下的目录路径、修改任一密码或从损坏设置恢复时，`save()` 先在 `withKeyAccess` 密钥锁内递增 `epoch`，清空待执行定时器与等待状态，并在目标或目录变更时清空内存和持久化的 `sync:keyStatus` 与 `sync:keyStatusScope`。进行中的同步通过 `syncDav(..., { current })` 的 `options.current` 回调检查 `epoch` 是否仍有效；一旦失效，该次同步不再写入远端密钥文件，也不在密钥锁内写入本机 API Key、基线或 `sync:keyStatus`，调用方同时丢弃其返回的 `Library`。

## 演示入口

开发服务器上打开 `?demo=1` 时，`src/app/demo.ts` 先把 `src/example.ts` 的样例写入内存平台，再创建引擎，引擎因此不会另外添加默认的服务商和助手。演示不读写真实数据和密钥，不联网，同步不可用。

演示时界面上方显示「演示数据」横条，界面放在横条下方的 `.sp-demo-frame` 中。该容器设置了 `transform`，是界面中 `position: fixed` 元素的包含块，所以界面只占横条以下的区域，横条不会盖住控件。入口和横条都受 `import.meta.env.DEV` 限制，不会进入生产构建。

## 测试

应用外壳、同步和引擎单元测试使用 Vitest（内存平台与替身）：

- `src/app/sync.test.ts`、`src/app/sync.keys.test.ts`、`src/app/sync.save-race.test.ts`：同步调度、地址校验、凭据绑定、读失败保护、退避补同步、切目录失效与保存竞态
- `src/app/providerKeys.test.ts`：来源不符的旧 API Key 提示、清除与同步状态展示
- `src/app/draft.test.ts`：设置草稿的比较和跟随规则
- `src/sync/recovery.test.ts`、`src/sync/keys.test.ts`、`src/sync/sync.test.ts`、`src/sync/dav.integration.test.ts`：合并恢复、加密密钥同步与 WebDAV 并发控制
- `src/engine/guards.test.ts`、`src/engine/engine.test.ts`、`src/engine/fixes.test.ts`：异常库启动保护、服务地址校验、预设缺失与引擎核心流程
- `src/engine/models.test.ts`：模型和思考等级的选择与请求参数、涩涩模式文档前置提示词与助手设定、话题分支、生成状态，以及相关字段的重启和同步
- `src/engine/conversation.test.ts`：编辑、删除、重答时的选中分支、发送时间、正文流式预览，以及文档前缀在多轮请求中的位置
- `src/engine/completion.test.ts`：完成时间、断线重发、思考阶段、涩涩回复的完成时机，以及断线或停止的回复在后续请求中的回放
- `src/engine/branches.test.ts`：分支选择记录在切换、重答、编辑、删除、重启、同步和旧库中的行为，畸形与失效条目，未回答提问的重答和发送，以及启动和同步合并后选中有回复的提问时的修复
- `src/engine/cacheUsage.test.ts`：`usage` 的读取和累加、`stream_options` 被拒绝后的重发条件（包括 Google 的错误格式）、重答编辑分支时的缓存统计，以及该字段的重启、同步和旧数据读取
- `src/shared/messageActions.test.ts`、`src/shared/pending.test.ts`：消息时间和缓存命中率的格式、错误文案、等待状态，以及「重新回答」按钮和未回答提问的提示

```sh
npx vitest run src/app
npm test
```
