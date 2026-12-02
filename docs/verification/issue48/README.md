# Issue #48 期限境界の回帰試験

基準は PR #49 マージ後の `0ea3ba14272f934b488bae85d8e5388df22fff44`。G1-08 の差分は `e6a1826`、PR35 F-01 の差分は `a368dd2`。両コミットともテストだけを変更した。

## 修正前の観測

PR #47 の全体回帰は 2,703 成功・1 失敗（G1-08 の実呼出し 0、期待 1）、PR #49 は 2,710 成功・1 失敗（F-01 の `checked` が false）だった。今回の基準コミットでは、並列度2の全体回帰が 2,711/2,711、各ファイルの単独実行も 6/6・20/20 で、自然発生の失敗は各条件で 0/1 回だった。[PR #47](https://github.com/KM9250/Multi-agent-Platform/pull/47) ・ [PR #49](https://github.com/KM9250/Multi-agent-Platform/pull/49)

次の表は基準コードの診断用コピーで採った実測値である。単位は ms、原点は G1-08 が受理、F-01 が START receipt。元のアサーションを残し、一度は計測のみ、もう一度は各ケースの該当箇所で 100 ms の同期遅延を追加した。追加位置は G1-08 が予約後の `beforeIntentCommit`、F-01 が2回目の Intent をコミットした後、親権限内で行う `canSend`。この実験で過去と同じアサーション失敗を再現できた。過去の各実行で実際にどの処理が時間を使ったかは特定できていない。失敗時の元出力は ZIP 内の `logs/before-controlled-ipc.log` に収録した。[実行ログ（ZIP）](run-logs.zip)

失敗したアサーションの抜粋。

```text
PR35 F-01: deadline during the final permission check prevents external entry
  false !== true

G1-08: real synchronous event-loop blocking cannot turn an expired response into success
  0 !== 1
```

| 基準コードの条件 | 観測した順序 | 永続状態 |
| --- | --- | --- |
| G1-08、計測のみ | 予約 +25 → Intent +31 → entry +33 → 期限 +80 → 返却 +153 → 完了 +157 | 実呼出し1、`DISCARDED`、15 token の完全な Usage、期限 receipt 1、公開0 |
| G1-08、遅延注入 | 予約 +31 → Intent 前 +34 → 期限 +80 → 完了 +138 | 実呼出し0、`FAILED / DEADLINE_EXCEEDED`、予約 2,249 token、receipt 0、公開0 |
| F-01、計測のみ | 初回 entry・返却 +33 → 2回目 Intent +129 → 最終確認 +144 → ステップ期限 +152 → 確認復帰 +344 → FINISH +353 | 最終確認に到達、2回目の実呼出し0、attempt は `REVIEW_REQUIRED` |
| F-01、遅延注入 | 初回 entry・返却 +45 → 2回目 Intent +126 → 親権限内の確認 +131 → ステップ期限 +163 → FINISH +245 | 最終確認に未到達、2回目の実呼出し0、attempt は `DISPATCH_INTENT` |

## 修正後に検証する契約

| 停止する境界 | 必須の観測 | 予算・receipt・公開 |
| --- | --- | --- |
| G1-08、送信前 | 予約後、Intent のコミット前に 80 ms の期限を 1 ms 超える。実呼出し0、dispatch 時刻なし、Run は `FAILED / DEADLINE_EXCEEDED` | 予約行1件が `RESERVED / UNKNOWN` で残り、予約 token を全量計上。実費欄は null、応答 receipt 0、公開0 |
| G1-08、Provider entry 後 | FakeProvider のコールバックに1回入り、実際に120 ms 同期ブロックする。返却時は abort コールバック未配信、80 ms 超過、Run は同じ期限失敗 | 呼出行は `DISCARDED`。入力10・出力5・合計15 token を確定し、予算計上は15。期限 receipt は対応する呼出しに1件、message・revision は null、公開0 |
| F-01、最終権限チェック前 | 2回目の Intent が別の SQLite 接続から見えた後、親権限内で保存済みのステップ期限に進む。最終チェックの到達0回 | Invocation は `REVIEW_REQUIRED / CONTINUATION_EXPIRED`、2回目の attempt は `DISPATCH_INTENT / UNKNOWN` |
| F-01、最終権限チェック内 | 同じ Intent を観測し、親権限外で実 payload の送信許可を確認するコールバックに1回入ってから期限に進む | Invocation は `REVIEW_REQUIRED / MODEL_REVIEW_REQUIRED`、2回目の attempt は `REVIEW_REQUIRED / UNKNOWN` |

G1-08 では Coordinator の壁時計と単調時計、アプリの `Date`、期限タイマーを同じテスト時刻に合わせる。送信後のケースでは、entry から `Atomics.wait` が復帰するまでを実際の `performance.now()` で計測し、その経過分だけテスト時刻を進める。両ケースで DB のユーザー取消時刻は null、会話のメッセージは元のユーザー入力だけで、権限のない読者には `FORBIDDEN` を返す。タイマーを処理して同じ Run を再実行しても、応答・呼出し・予算・receipt は初回停止時と一致する。

F-01 では fixture の書込接続で `unixepoch('subsec')` をテスト時計に合わせる。SQL トリガー、`map_recovery_now()`、単調時計、Node のタイマーが同じ 50 ms の期限を参照する。観測用の別接続はコミット済み行を読む。双方で actor・宛先・データ分類・source digest が一致し、初回の合成 Provider 呼出しは read 本文0件、2回目の送信と Action は0件。モデル予約2件、ローカル read 1件、確定 token は入力1・出力1、未解決予約は入力20・出力20。START・FINISH receipt が各1件、STOP receipt は0件で、リースは有効で、Artifact の公開は0件。同じ Plan の再実行でもこれらを維持する。既存のユーザー停止要求は、実時計で別に実行する。

補助の対照試験では、同じ fixture と権限で最終チェック内の時計を期限の **1 ms 手前** に進めた。2回目の Provider は許可された source 1件を受け取り、Invocation は `COMPLETED / AWAITING_PLAN_REVIEW`、Artifact 1件、未解決予約0となった（1/1）。

## 実行記録

| 修正後の検証 | ファイル並列度 | 成功した実行 / 総実行 | 各回の成功件数 / 全件数（初回順） |
| --- | ---: | ---: | --- |
| G1-08 のファイル単独 | 1 | 3/3 | 7/7, 7/7, 7/7 |
| F-01 のファイル単独 | 1 | 3/3 | 21/21, 21/21, 21/21 |
| `npm run test:app-data-redteam` | 2 | 3/3 | 137/137, 137/137, 137/137 |
| `npm test` | 2 | 3/3 | 2,713/2,713, 2,713/2,713, 2,713/2,713 |

表の各実行は独立した Node プロセスで、失敗・取消・skip は各回0件。全体回帰3回は順に実行し、その後にファイル単独と redteam を繰り返した。型検査とビルドは各1回、いずれも終了コード0。

検証は Node v24.22.1、npm 11.9.0、SQLite 3.53.4、Linux x64（4 CPU 相当、16 GiB）で行った。秘密を含む環境変数を継承せず、`.env` のない独立 worktree で実行した。対象の生成は FakeProvider、継続処理は fixture の合成 Provider。実 Provider へのリクエスト・費用はいずれも0。

同じ条件のコマンドをリポジトリのルートで実行できる。

```sh
run_clean() {
  env -i PATH="$PATH" TZ=UTC LANG=C.UTF-8 "$@"
}
run_clean npm run typecheck
run_clean npm run build
for test_file in test/app-data-redteam.test.ts test/coordination-pr35-audit-regressions.test.ts; do
  run_clean node --experimental-transform-types --loader ./test/ts-loader.mjs \
    --test --test-concurrency=1 "$test_file"
done
run_clean npm run test:app-data-redteam
run_clean npm test
```

ログ一式の ZIP には、基準コード用の診断プローブ2本と期限1 ms 手前の対照プローブも含む。基準コミットの `test/` に診断プローブを置き、JSON 内の `commands.legacyTrace` を実行すると計測のみ、同じコマンドに `ISSUE48_DELAY=1` を渡すと100 msの遅延注入となる。[実行ログと診断プローブ（ZIP）](run-logs.zip)

回ごとの開始時刻・件数・終了コード・ログの SHA-256、修正前後のタイムラインを JSON に収録した。基準コードの補助実行でファイル単位だけを報告したログと、loader がケース実行前に終了した開発時の試行も別に記録した。合成データでの観測回数と実行条件が、この成功率の範囲である。[実行記録とタイムライン](results.json)
