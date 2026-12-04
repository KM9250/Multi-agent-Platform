# MAP 無人格マルチエージェント・ベースライン v0.1

DATA-1 の公開回答用入力を、同じ架空の依頼・原文で N0 と N1 の間で比較する。N0 は Neutral Supervisor 単独、N1 は同じ Supervisor に Task Analyst と Evidence Checker をこの順に加えた条件である。6 ケースは構造検証用の dev セットである。

## 実験条件

| 固定する項目 | 値 |
| --- | --- |
| Supervisor | `neutral-supervisor`。業務指示のみ。受信者はこの Persona 1 名を明示 |
| 履歴と追加資料 | 履歴窓 8、先頭固定なし、`summaryMode=off`、`contextMode=none` |
| 生成 | 合成 Provider／モデル `synthetic`、Thinking budget 0 |
| Worker | `fixed_serial`。N0 は空、N1 は `task-analyst` → `evidence-checker`。各 Worker は 1 回、出力上限 512 token |
| 再現情報 | 入力セット、Gold、条件別の役割プロンプト、実際の回答用 system instruction の各 SHA-256 と実行コミットを記録 |

`prompt_hash` は役割指示と Worker 順序を含むため、条件ごとに値が決まる。`answer_instruction_hash` は回答を生成するアダプターの入口で採取する。各条件の Persona 設定は MAP のリポジトリ API で保存・再読込して検証する。[役割 fixture](../../../test/neutral-baseline/roles.ts)

## 何を観測したか

- **DATA-1** では、各ケース・各条件に専用の一時 DB を用意し、通常の GenerationCoordinator でユーザーメッセージから回答公開まで実行する。合成アダプターの入口で、公開回答用の入力にどの原文と非公開レポートが届いたかを確認する。Worker の報告には由来を識別できる合成テキストを使う。[生成と観測](../../../test/neutral-baseline/flow.ts) ・ [公開境界の検証](../../../test/neutral-baseline/flow.test.ts)
- **SA-1** では、既存の `runFixedSerialPipeline` と `SubAgentTaskContract` / `SubAgentTaskResult` を通す。Worker が受け取る原文、先行結果、実行順序を検査する。返却された `taskId` または `subAgentId` が一致しない場合に後続が止まることも検証する。DATA-1 のサーバー実行では非公開のテキストレポートを使うため、両経路を個別に試験した。[Worker 契約の検証](../../../test/neutral-baseline/flow-contract.test.ts)
- **Gold** は原文とは別に版付けし、支持される事実・禁止断定・判断を保留する条件のそれぞれに資料 ID と引用を持たせた。評価器は原文との対応と出力の参照 ID を検査する。E06 の命令文は出典付きの引用資料として渡る。[架空の原文 E01–E06](../../../test/neutral-baseline/dataset.ts) ・ [暫定 Gold](../../../test/neutral-baseline/gold.ts) ・ [出力契約](../../../test/neutral-baseline/output.ts)

| DATA-1 の実測 | N0（6 ケース） | N1（6 ケース） |
| --- | ---: | ---: |
| Worker 呼出し総数 | 0 | 12 |
| Checker の入力に Analyst 報告が含まれたケース | 該当なし | 6/6 |
| Supervisor の入力に全原文が含まれたケース | 6/6 | 6/6 |
| Supervisor の入力に非公開レポートが含まれたケース | 0/6 | 0/6 |

6 組すべてで、個別採番のメッセージ ID を正規化した公開回答用リクエストが N0 と N1 で一致した。実 Provider 送信・実 Embedding 呼出し・外部費用はいずれも 0。

`handoff_delivered` は回答用入力で既知の非公開レポートを観測したかを表す。回答呼出しに到達しなかった場合は `null` になる。Worker の実行、入力への到達、モデルがその内容を利用したかは別の観測である。合成回答を用いた今回の記録では、意味品質・出典の妥当性・人格差は未測定で、対応する欄は `null`。トークン数は合成アダプターのカウンター、latency はローカル実行の経過時間である。[ケース別の観測記録](observations.jsonl)

## 回帰試験と再現

基準 main は `19fb0e93631079999f67af6433d5e50da2671cc1`、検証した実装 HEAD は `c924639281dd273409c2618e217b382edd825c7d`。Node v24.22.1、npm 11.9.0。

| 検証 | 成功 / 全件 | 失敗 | 終了コード |
| --- | ---: | ---: | ---: |
| 型検査 | 完了 | 0 | 0 |
| 無人格ベースライン | 23 / 23 | 0 | 0 |
| 既存 SubAgent | 21 / 21 | 0 | 0 |
| 既存 MEM-3 評価 | 122 / 122 | 0 | 0 |
| 全体（npm test） | 2,740 / 2,740 | 0 | 0 |
| 観測レコードの出力 | 12 / 12 条件 | 0 | 0 |

各コマンドの開始時刻・実行 HEAD・終了コード・ログの SHA-256 を保存した。観測コマンドの標準出力は observations.jsonl、標準エラーは ZIP 内の observations.log に収録した。[実行記録](verification.json) ・ [生ログ一式（ZIP）](run-logs.zip)

リポジトリのルートから、既存のオフライン検証ラッパーで実行できる。最後のコマンドは E01–E06 × N0/N1 の観測を JSON Lines で標準出力に書く。

```sh
node test/bench/offline.mjs npm run typecheck
node test/bench/offline.mjs npm run test:neutral-baseline
node test/bench/offline.mjs node --experimental-transform-types --loader ./test/ts-loader.mjs --test --test-concurrency=2 test/subagent-foundation.test.ts test/subagent-pipeline.test.ts
node test/bench/offline.mjs npm run test:mem3-eval
node test/bench/offline.mjs npm test
node test/bench/offline.mjs npm run --silent eval:neutral-baseline
```

## 次の判断

Worker 結果を用いた Supervisor の回答品質を評価するには、評価専用の非公開 handoff を別 PR で設計する必要がある。候補は、同一 run・actor・room・Supervisor と原文の版に束縛した packet を作り、受け渡し時に権限と出典を再検証する方式。公開履歴への露出、権限失効、別 run の結果混入を検証対象とする。

人手レビューでは、まず数ケースで Gold の内容と優先度を確認する。たとえば E03 は見積額と予算上限の区別、E05 は両方の有効な規定と優先順位未決定の扱いを確認できる。その後の P1 は利用者が保持するファインモーションの既存人格設定を Supervisor に適用し、役割・資料・Worker・モデルを固定する。P2 は人数や分担も変わる別の比較である。共有 live 費用台帳の正本が復旧するまで実 Provider 送信は対象外とする。
