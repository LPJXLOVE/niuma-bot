> 版本化实现与验证摘要见 [MEMORY-VALIDATION.md](MEMORY-VALIDATION.md)。本文保留各阶段历史记录；`results/` 链接指向本地生成、未提交的原始实验资料。

> 辅助模型自动路由已接入记忆改写和重排：同服务商低价已登记模型优先，之后同团队候选；失败共享冷却与词法降级。真实验证 Pro→Flash、无 Flash→Luna 各 3/3，Claude 中转不支持的情况已保留。详见 [辅助模型报告](results/memory-auxiliary-2026-12-05T03-31-29-519Z/FINDINGS.md)。

> 最新检索对照：已实现 full / lexical / expanded / hybrid 四路径，并真实比较两种向量模型。24 题各重复 3 次，无向量改写与多语言向量均 72/72。默认改为无需向量的 expanded，117 项本地检查通过。详见 [向量是否必要：完整报告](results/memory-retrieval-2026-12-05T02-47-10-511Z/FINDINGS.md)。

> 当前进展（2026-12-04 续测）：已修复成员归属、Flash 选择器模式与目录覆盖；新增 195 次真实 Flash 调用。110 项本地检查通过。详见 [最新真实报告](results/memory-live-2026-12-05T02-25-18-750Z/FINDINGS.md)。下文前两轮结果为历史阶段记录，不能与本轮准确率混算。

# Bot 记忆改进：实现与第一轮验证

第一轮（本地）目标：先修复确定的写入/召回问题，再验证会话消息前缀能否稳定保留。下文第一轮检查使用合成数据和本地假模型。用户随后明确授权不限预算的真实 Flash 评测，结果见文末第二轮。

## 实际结果

| 检查 | 修改前 | 修改后 | 能说明什么 |
|---|---:|---:|---|
| 固定记忆管线用例 | 3/8 | 8/8 | 修复了五个可确定复现的问题，不是回答准确率 |
| 10 轮回放，完整保留上轮消息前缀 | 0/9 | 9/9 | 消息结构具备复用前缀的条件，不是实际缓存命中率 |
| 真实 API/Worker 请求捕获 | 未测 | 连续两轮消息前缀完全一致 | 在本地假模型服务链路中验证接线正确 |
| 单元检查 | — | 66 通过 | 包括空选择、长正文、指代、快照、失效和去重 |
| 扩展集成检查 | — | 37 通过 | 真实 Postgres/Redis/API/Worker/容器；只有模型为假 |

8 个固定用例在修改生产代码前已记录基线；评判条件在前后两次运行间没有改变。五个改善项为：仅 feedback 时仍有明确行为语义、短句进入召回、尊重有效空选择、长正文保留、60 条近期候选以外的关键词命中仍能进入候选。

证据文件由脚本生成在 `evals/results/`（该目录不进入版本控制）：

- `memory-regression-before.json`：修改前基线及 Git 提交标识。
- `memory-regression-after.json` / `.md`：同一组用例的修改后结果。
- `memory-cache-replay.json`：旧临时注入器与新上下文回放的 10 轮对照。
- `memory-context-e2e.json`：真实服务请求捕获的检查结果，模型、缓存和费用边界明确标注。

## 实现

- 存储正文上限由 500 字改为 16000 字；超限整条拒绝，不再静默截断。提示词仍按小预算加载，长文召回预览限制为 1600 字，并保留按 ID 读取全文的入口。长正文不参与自动整理的压缩/合并。
- 明确用户偏好和已确认约定在适用范围内生效，背景资料中的指令不能覆盖当前用户要求。只有 feedback 的情况同样生成行为分区。
- 关键词预排后再交给模型选择器，短指代结合最近对话；有效空结果与无效输出分开。服务失败时关键词兜底同时支持情景摘要。
- 复盘、文件回写和自动整理通过统一记忆服务处理修改/删除。更新使用版本条件写入，立即清空旧 embedding；异步向量回填也检查版本，防止旧计算结果覆盖新正文。
- 向量默认关闭。显式 `MEMORY_EMBEDDING_ENABLED=1` 才启用；兼容 `MEMORY_EMBEDDING_DISABLED=0` 的显式开启方式，`MEMORY_EMBEDDING_DISABLED=1` 始终优先禁用。没有删除原有向量数据。
- 模型引擎使用按内容签名复用的记忆快照。命中次数和最近命中时间不影响快照；新增、修改、删除、信任状态或有效性改变时重新构建，优先保证当前事实正确。
- 精确当前时间从系统背景移至该轮上下文事件。事件在 `messages.content.memoryContexts[botId]` 中保存，和用户原文 `content` 分开，无需数据库迁移。回放为独立 system 消息，内部元数据不发给模型。
- 快照只在变化时保存；相同有效召回不重复注入；token 估算不重复计算未发送的快照和引用副本。
- 回放先验证来源内容指纹及有效性。来源修改、删除、过期或 pending 后，旧召回不再重放。删除还清理内部召回/快照副本。

## 明确的限制

- 不是“零缓存损失”：本轮选择了记忆事实改变时刷新快照的保守策略；工具集合、其他动态背景、压缩、模型/服务商和缓存有效期仍影响实际命中。
- 主要验证模型引擎的单聊路径。外部 Claude Code/Codex 引擎未接入该快照/事件机制；群聊会转换和合并历史消息，尚未验证相同程度的前缀稳定性。
- 内部事件保存在消息元数据中，尚未拆成独立数据库表。此结构保留用户原文，但不是完整的事件溯源系统。
- 删除清理的是本轮机制产生的派生副本；不会擅自删除用户原始发言、旧助手回复、文件或历史情景摘要。这不是全站按主题遗忘功能。
- 召回事件增加保留上下文。10 轮合成回放的最终序列化消息由 1759 字节变为 3199 字节；这些不是 token 数。总成本可能受到上下文增长影响，需要真实服务商计费数据判断。
- 关键词预排改善候选覆盖，但不能保证同义词检索等价于向量。未做真实模型的有/无向量准确率对照。
- 仍存在专门的用户画像、团队记忆和批量导入入口；本轮没有宣称所有写入已经归并成一个事务服务。
- 尚未测真实回答准确率、真实首字延迟、实际缓存读取/写入 token 或总费用，不据此宣称节省百分比。

## 复现

在 `apps/server/` 下：

```sh
# 固定用例（before 文件是本轮修改前生成的记录，不要用新代码覆盖它）
node --import tsx evals/memory-regression.ts --label after --compare evals/results/memory-regression-before.json
node --import tsx evals/memory-cache-replay.ts

# 单元检查
node --import tsx --import ./test/unit-env.ts --test test/54-memory-index.test.ts test/65-memory-v2.test.ts test/104-memory-p0.test.ts test/105-memory-selector.test.ts test/106-memory-context.test.ts

# 真实本地服务集成检查，需要 Docker/Postgres/Redis；只重建测试资源
node --import tsx --test --test-concurrency=1 --test-timeout=120000 --test-global-setup=test/global-setup.ts test/18-templates.test.ts test/26-learning.test.ts test/35-share-memory.test.ts test/56-memory-files.test.ts test/64-memory-hardening.test.ts test/66-memory-v2-e2e.test.ts test/107-memory-context-e2e.test.ts
```

第一轮完成时尚未执行真实模型评测。之后用户已明确授权费用，按以下第二轮执行。

## 第二轮：用户授权后的真实 DeepSeek Flash 评测

[完整结论与证据](results/memory-live-2026-12-04T19-06-44-060Z/FINDINGS.md)。响应模型为 `deepseek-flash`，使用官方接口。两组生产源文件在测试期间保持不变，并在结束时校验指纹。

- 主实验：13 个问题 × 3 次 × 新旧两组，另有各 3 段 × 6 轮连续对话，共 602 次真实模型调用。
- 长正文末尾条件：旧版 0/3，新版 3/3。
- 双方都完成的 36 对：旧版答对 26，新版 30。完整用例为 26/39 与 32/39；旧版 3 次执行超时有环境干扰，不能全部算成算法收益。
- 连续对话后续轮缓存命中率 92.98% → 98.51%；未命中 token 13765 → 2954（减少 78.5%）；该段费用估算减少 54.9%。中位耗时 1.301s → 1.308s，未显示更快。
- 主实验完整流程费用估算旧版 $0.093287、新版 $0.093131，基本相同。
- 评测第二轮曾保留 26 个已完成用例的容器，出现资源竞争；清理记录和超时记录均保留。另按用例清理容器完成 38 次真实调用的复核，原训练超时未复现，但新版也出现 148 秒慢任务。因此不能声称整体执行速度改善。
- 30 次真实选择器诊断：默认思考模式/120 token 有效 JSON 为 5/10；思考模式/512 token 与非思考模式/120 token 都为 10/10。非思考模式中位耗时约 0.802s。此项只验证格式、ID 和时限，不验证语义相关性，该阶段尚未修改生产选择器配置；续测已修改并用真实 SDK 验证。
- 多成员偏好与私事隔离仍失败，同义召回仍不稳定。两组都关闭向量，本次没有证明向量可永久移除。
- 连同预检，共 671 次真实调用；按官方非高峰标价估算约 $0.2006，不是账户账单。临时服务、数据库、Redis 数据、容器和卷已验证清理。

复现主实验需要先创建旧版工作树（本次使用的临时工作树在测试结束后清理）：

```sh
# 在仓库根目录创建旧版；依赖复用当前仓库 node_modules
 git worktree add --detach /tmp/openbot-memory-baseline-20261204 105a0c3
 ln -s "$PWD/node_modules" /tmp/openbot-memory-baseline-20261204/node_modules

# 然后在 apps/server 下；实际服务商按自己的 ID 指定，密钥仅经内存传递
node --env-file=../../.env --import tsx evals/with-provider.ts --provider <provider-id> --model deepseek-flash --script evals/memory-live.ts -- --repeat 3
```

当前评测脚本已补充逐用例容器清理及超时取消；原主实验运行的脚本副本与环境干预记录保存在结果目录，主实验原始结果未被这些后续修正覆盖。
