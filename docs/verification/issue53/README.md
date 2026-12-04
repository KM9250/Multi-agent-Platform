# Issue #53 のオフライン検証

[PR #55](https://github.com/KM9250/Multi-agent-Platform/pull/55) は `main` の `5195bcde62537cfe370350cc4eb1f006a8b5b478` を起点にした。以下の試験を実施したコードは `054056e4a75accc3f3b021e87985820311f47ac8`。検証記録のみを別コミットで追加した。

## 回帰試験

| コマンドまたは対象 | 結果（成功 / 全件） | 元ログ |
| --- | ---: | --- |
| npm run typecheck | 成功 | `typecheck.log` |
| npm run build | 成功 | `build.log` |
| npm run test:neutral-baseline | 23 / 23 | `neutral.log` |
| npm run test:mem3-eval | 122 / 122 | `mem3.log` |
| #53 専用試験 | 46 / 46 | `issue53.log` |
| npm test | 2,789 / 2,789 | `full.log` |

全体試験には対象スイートも含まれる。各実行のコマンド、テスト数、終了コード、ログのSHA-256は検証記録に収録した。[検証記録](verification.json)・[元ログ一式](run-logs.zip)

各コマンドは空の環境から PATH 等の実行に必要な設定だけを渡し、リポジトリの `test/bench/offline.mjs` で起動した。Node の HTTP と fetch はローカル接続に限定し、検証プロセスでは外部 IP への TCP 接続も遮断した。Provider の試験は注入した mock transport または synthetic adapter を使用した。**実モデル API 送信は0件、利用料は0円**。本番の請求明細・残高・トークナイザーとの実測比較は今回の対象外。

## 物理送信と永続状態

以下は `test/multi-provider-generation.test.ts` の33ケースを1回実行した内訳。各ケースの模擬 POST 先・台帳状態・Usage 完全性・模擬費用は `issue53.log` にある。アダプター単体試験や他スイートの再実行分は含めていない。

| ケース | mock POST | 永続結果 |
| --- | ---: | --- |
| Hydrogen と4 Worker候補の各ペア、Luna → Haiku → Hydrogen | 11 | COMPLETED 11 |
| 検索付き回答、結果COMMITのACK喪失、先行Workerの保存済み報告の削除 | 3 | COMPLETED 3。後続Workerの送信・結果再送は0 |
| HTTP 401・429 | 2 | REJECTED 2、Usage UNKNOWN |
| 不完全出力 | 1 | INVALID 1、Usage COMPLETE |
| 不完全・矛盾したUsage | 2 | INVALID 2、Usage PARTIAL |
| 要求と異なる応答モデルまたは未確認版 | 3 | INVALID 3、Usage PARTIAL |
| HTTP 503、通信切断、送信中の取消 | 3 | OUTCOME_UNKNOWN 3 |
| Intent COMMIT のACK喪失、Intent後・送信前の期限切れ | 0 | OUTCOME_UNKNOWN 2 |
| 応答取得後の認可撤回 | 1 | DISCARDED 1、Usage COMPLETE |
| 送信先・料金・ACLの設定不備、束縛の変更、長文入力 | 0 | Call行なし |
| **合計** | **26** | **28行** |

5つの正常構成では、実際の mock 送信先を Call 台帳、Manifest、送信した推論設定と突合した。後続 Worker は同じ Run の先行報告を出典付きで参照できる。Supervisor の入力と公開 History にその Private 報告は含まれない。Supervisor への検証済み handoff と #54 の Decision プロトコルは別工程で扱う。

## 料金と制約

混成モードは標準のテキスト処理に限定する。各 Call はホストの最大入力と最も高い適用可能な入力単価、最大出力と出力単価から予約し、応答後に確定できた Usage に基づいて精算する。不明分は元の予約を保持する。OpenAI の reasoning は出力の内数。Anthropic の通常入力、キャッシュ読取、5分・1時間の書込はそれぞれ1回だけ計上する。入力上限は最大16,384。Haiku の100,000超、OpenAI の272,000超は送信前に除外した。[モデル・API・推論設定の対応表と予約例](../../multi-provider-model-support.md)・[モデル別料金JSON](../../multi-provider-pricing-2026-12-04.json)

変更はホスト設定、生成アダプター、Coordinator・Context・料金処理、Persona／Worker 設定の保存と既存エディター、試験とドキュメントに限った。既存の N0/N1、MEM-3 の評価用データ、共有 live 台帳、旧不明予約への書き込みは行っていない。[変更ファイル一覧](https://github.com/KM9250/Multi-agent-Platform/pull/55/files)
