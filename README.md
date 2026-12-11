# 跨馆借展装箱交接核验台

用离线文件核对出借馆的装箱册、接收馆的独立回执及库房安排。所有示例均为虚构。分钟、克及字节位置采用整数。时间窗和证据范围采用左闭右开。

## 使用

体检命令为 `npm test`，构建为 `npm run build`，完整演示为 `npm run acceptance`。构建后 `npm run loan-vault -- preview` 可读取以下文件参数。

| 选项 | 输入 |
| --- | --- |
| `--catalog` | 目录版、借展册、部件、运输箱与库房窗口 |
| `--inventory` | 每个收件渠道的编号及相对文件名 |
| `--receipts` | 接收馆对确切封册、箱号和封条的检查 |
| `--plan` | 每册候选入库时段及库房关闭范围 |
| `--at` | 截止分钟 |
| `--width` | 每次读取的字节数，缺省 8192，范围 1 到 65536 |

`issue` 在同样参数上加 `--report`，生成一次性报告。 `verify` 从报告取截止分钟，使用同一组输入重算。 `trace` 以 `--report --inventory --book --object` 取回档案记载的原字节区间及 Base64；加 `--crate` 时改为取回该册在损坏计数页下仍可恢复的整箱封存段。 `read` 检视报告。 `compare` 用 `--before --after` 对照两份已出具报告。

`unloading` 使用 `--report --receipts --at` 核对实际卸货。签出用 `issue-unloading` 加 `--out`，复核用 `verify-unloading`。 `ledger` 用 `--report --ledger` 对照签发与现场排班。 `condition` 用 `--report --diary --at` 核对装载前与入库现场的记录，两者也能用对应 `issue-*` 命令签出文件。

## 来件

一个帧使用十进制 **UTF-8 字节数**、冒号、对应长度的 JSON 和一个换行字节。每册以 `open` 开始，按 ordinal 依次收 `piece`，在 `close` 核对条目数和内容摘要。内容摘要是各条 JSON 原始载荷的 SHA-256 小写十六进制，用换行号连接后再算 SHA-256。证据中的起止覆盖帧，含长度头和末尾换行。

目录按册保存出借方、接收方、入库时段、预期箱件和质量容差。库房只接收归属正确、实际装载符合预约时长和重量的册。独立回执按册、封条、确切内容摘要与接收馆查找，同一分钟出现互斥结论会留待复核。后续出现的相邻独立件仍各自办理。已出具报告同时绑定目录、回执、计划、来源及确切观察结果。验证要求配套原件和报告对应，允许用不同的块大小读取原件。

合成输入及完整字段例见 `tests/fixtures.ts`、`tests/field.test.ts`。原始档案均在独立目录准备，在正式输出处拒绝覆盖同名文件。

## 一箱先收与换页修订

一卷交接册可以对应两只以上运输箱（同一 catalog loan 的 `pieces` 分属不同 `crate`）。当后一只箱的计数页（`close` 帧或其字节）损坏、整册无法闭合时，已按 ordinal 连续解析的部件帧不会被丢弃：摄入层把它们按同箱连续段恢复为 `recovered` 册，每段给出箱号、ordinal 起止、该箱原始载荷摘要链 `scopeProof`（与册闭合摘要同一算法，只覆盖本箱帧）及字节区间。恢复段只支持分箱核验，绝不冒充已收齐的整册。

- 报告 `checked[].state` 在既有状态外增加 `partial_ready` / `partial_held`，并带 `partial.readyCrates`、`partial.pendingCrates` 与 `reasons`（如 `count_page_unverified`、`crate:<箱>:seal_receipt_missing`）。箱行在恢复场景带 `scopeProof`、`ordinals`、`recovered:true`；部件行带目录中的展签编号 `display`。展签清单完整、`condition` 正常或个别箱已确认，都不能把未闭合册判成 `ready`；待核箱保持 `pending`。
- 独立回执仍按册、箱、封条、博物馆与分钟窗口查找，但比对的摘要是该箱 `scopeProof`。因此前一箱凭证独立可读时，该箱可先安排接收：计划请求可加可选字段 `crate`，只有该箱部件全部物理合格且箱级回执 `confirmed` 时，该请求才 `scheduled`（质量只计本箱）；不带 `crate` 的册级请求在 `partial_ready` 下也可按 `partial.readyCrates` 的质量安排入库，决策带 `stagedCrates` 标明实际只接收哪些箱，册结论仍为部分接收；在既有 `ready`/`receipts_held` 等状态下，册级请求的门禁与原来一致（非 `ready` 即 `not_ready`）。
- 换页补来正确的另一封存版本时，把损坏原件与替换件作为两个来源（或带更晚 `received` 的版本）同时备齐，回执也按各自分钟写入同一文件，再用较早 `--at` 出旧报告、较晚 `--at` 出新报告。替换件本身通过整册闭合与全箱回执后，新结论才是 `ready`；`compare` 除既有变化类别外还会给出 `crate_scopes`（箱级摘要/阶段变化）。旧报告可用同一组输入在原截止分钟重放，并用 `trace --object` 或 `trace --crate` 取回已收箱的原始帧/整段字节与 Base64，原始封存范围保持可验。
- 互斥的重复换页版本（`received` 或整册摘要不同）仍判 `duplicate_conflict`，不得把两个版本的部件拼成同一册；字节与 `[received, proof]` 完全相同的重复补来只是同一封存版本，按同一册去重。完整端到端规则见 `tests/handover-scenario.test.ts`。
