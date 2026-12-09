# Issue #54 の検証記録

PR #55 マージ後の `main` は `002ac2af48468d66119d613f2140468ab224e3cb`。以下は独立ブランチの実装コミット [`1616cc3fe9`](https://github.com/KM9250/Multi-agent-Platform/commit/1616cc3fe96bcf804b4088de80f61ba0f78da79f) で実行した結果で、検証記録は別コミットに収録した。

| 検証 | コマンド | 結果（試験件数は PASS / FAIL / SKIP / CANCEL） |
| --- | --- | --- |
| 型チェック | `npm run typecheck` | 終了コード 0 |
| 本番ビルド | `npm run build` | 終了コード 0 |
| 判定アダプター専用試験 | `npm run test:decision-providers` | 81 / 0 / 0 / 0 |
| 日本語モック比較 | `npm run --silent eval:decision-providers` | 12 / 12 組完了 |
| Neutral baseline | `npm run test:neutral-baseline` | 23 / 0 / 0 / 0 |
| MEM-3 評価基盤 | `npm run test:mem3-eval` | 122 / 0 / 0 / 0 |
| 全体試験 | `npm test` | 2870 / 0 / 0 / 0 |

全体試験には専用試験と既存の回帰試験を含む。Node.js v24.22.1、npm 11.9.0 を使用した。各行のコマンドは `node test/bench/offline.mjs` 経由で実行した。環境変数を PATH、LANG、隔離した npm キャッシュのみに絞り、対象の3社のキーを渡さず、Node の fetch と HTTP(S) クライアントの接続をローカルに限定した。[実行コマンド・終了コード・件数・SHA-256](verification.json) ／ [7回分の原ログ](run-logs.zip)

## 日本語モック比較

資料受付に届いた質問、照明担当への依頼、受領へのお礼、対象が曖昧な投稿を、3社それぞれで評価した。各組の模擬 POST は1回で、真偽・選択・段階の回答を計36件記録した。**実 Provider への送信0件、実費0円**。比較で使った回答値は固定の模擬データであり、実モデルの精度は測定していない。[入力・質問・全12組の回答・Usage](mock-comparison.json)

Jev の `mock-jev` とモデル一覧は試験専用。Google の応答モデル ID は仕様上未報告として保存する。OpenAI Decisions のキャッシュ料金を確定できない場合や長文・地域料金が適用され得る場合は、見積額を `unknown` とする。既存の本番 Decision、Worker、Persona、共有台帳と旧評価データは、このオフライン評価から独立している。[API 契約・公式資料と再現手順](../../decision-provider-contracts.md)
