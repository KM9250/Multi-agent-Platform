# Gemini 3.8 Flash dev-smoke：実測開始前の確認結果

確認日：2026年12月2日 09:19（日本時間）。状態：**送信前停止（plan未作成）**。

PR #44 の指定HEADを使用し、キーのプロセス内参照とオフライン検証を確認した。元の共有live台帳とその永続保存先を特定できず、実Providerへは送信していない。指示書 `MAP_PR44_Codex_Execution_Instructions_v1.0.md` 4.3 の「台帳が見つからない場合は、新しい空の台帳で開始せず」に従う停止である。追加の課金承認待ちではない。

[機械可読記録](benchmarks/map-gemini-dev-smoke-results.json)には、未確認値をnullとして保存する。これは実測のcheckpointや台帳の `stop.reason` ではなく、plan作成前の確認記録である。

## 対象と確認済みの条件

| 項目 | 内容 |
| --- | --- |
| PR／ブランチ | [#44](https://github.com/KM9250/Multi-agent-Platform/pull/44)／`codex/gemini-model-support` |
| 確認対象commit | `8a576ae09599c3b69a2e52e84fdf40dc7fe5f503` |
| 実行予定 | `gemini-3.8-flash`、Thinking `low`、出力上限8,192、`dev-smoke` |
| 期待する応答モデル版 | `gemini-3.8-flash` の完全一致。未確認suffixの許可なし |
| 比較条件 | baseline／devのみ。Memory lexical、Decision／Workerなし、Summary initialのみ |
| キー | 同じ実行環境で `GEMINI_API_KEY` の存在を確認。値は出力・保存していない |
| 通信設定 | 選択中Cloud環境のNetwork secretと `generativelanguage.googleapis.com` の許可設定を確認。実認証・通信成功は未確認 |
| 台帳・campaign | 元live台帳未発見。新live台帳、plan、campaign、checkpointは未作成 |

`MAP_EVAL_LEDGER_DIR` と `MAP_EVAL_OUTPUT_DIR` は未設定だった。checkout外の出力候補 `/workspace/work/mem3c-evaluation/gemini-3.8-flash-dev-smoke-20261202` は未作成である。候補パスを実測済みの保存先として扱わない。

## 台帳探索と不足物

`/workspace` のhidden／ignoredファイルを含め、`evaluation.json`、`evaluation-binding.json`、`plan.json`、`worker.lock` を検索した（`.git` と `node_modules` は除外）。`/tmp` も検索したが、サービス用 `/tmp/codex-daemon-1000` は読み取り不可だった。このディレクトリを評価台帳の保管先とする記録は確認できていない。

確認できた保存物は次のとおり。

- `/workspace/Multi-agent-Platform/work/mem3c-global-ledger/synthetic/evaluation.json`：`mode: synthetic`。
- `/workspace/work/mem3c-evaluation/synthetic/`、同ディレクトリの `reanalyses/`、checkout内の `work/mem3c/synthetic/`：すべてsyntheticのplan／binding。
- `/workspace/work/mem3c-evaluation/synthetic-evidence.tar.gz`、`synthetic-evidence-pr43-v2.tar.gz`、`synthetic-evidence-pr43-v1.1.tar.gz`：内部のplanもsynthetic。元live台帳は含まれていない。
- `/workspace/shared`、`/workspace/library-files`、`/workspace/scratch`：元live台帳なし。

不足しているのは、**元の実測用 `evaluation.json` と関連checkpointの実体・出所、および従来の永続保存先**である。旧検証記録も元live台帳の未確認を記載している。実測台帳が以前存在したか、別環境にあるかは確定できない。synthetic台帳やmock transportの試験台帳を代用していない。既存台帳・lockの変更や削除も行っていない。

## ケース別状態

| 段階 | Case | 分類 | 実行 | 品質・引用・レイテンシ |
| --- | --- | --- | --- | --- |
| S1 | M01 | Memory | 未実行 | 未測定 |
| S2 | A01 | Archive | 未実行 | 未測定 |
| S2 | D01 | 日付 | 未実行 | 未測定 |
| S2 | C01 | 訂正 | 未実行 | 未測定 |
| S2 | I01 | 情報不足 | 未実行 | 未測定 |
| S2 | S01-1 | Summary initial | 未実行 | 未測定 |

予定6、完了0、失敗0、未実行6、送信結果不明0、採点済み0。実出力が存在しないため、注釈待ちの出力も0であり、品質判定自体は6件とも未実施。heldoutの実行は0件。要求モデルと実応答版の照合、response ID、finish reason、Usageは未取得。`score`／`report` や `agent_review` は実測plan・回答が存在するまで実行できない。

品質の採用判断、モデル比較、Summary off／autoの費用効果は判断できない。設定変更の根拠となる実測結果はまだない。

## 費用

| 段階 | 状態 | 今回追加のAPI費用 |
| --- | --- | ---: |
| 事前確認（S0 plan作成前） | PAUSED | 0円 |
| S1 | 未実行 | 0円 |
| S2 | 未実行 | 0円 |

今回の実Provider物理呼出しは0件、追加費用は合計0円。通常処理・索引・診断・judgeはいずれも0円。今回発生した結果不明呼出し0件、今回新たに保持した予約0円。

**過去からの累積費用、過去の未確定呼出し・保持予約、実台帳の上限、利用可能残額は未確認**であり、0円／1,000円残と補完しない。方針上の暫定上限は1,000円で、既存に低い明示上限があればそちらを優先する。baselineの次ケースに必要な予約は **319.276667円（2 USD相当）**。予約はまだ行っていない。これは予想請求額ではない。

価格版は `google-standard-gemini-3.8-flash-2026-12-01-ecb20261130-v1`、元通貨USD。価格snapshotの有効期限 `2026-12-31T00:00:00Z` 内であることを既存validatorで確認した。今回、公式価格の再取得やsnapshotの書き換えは行っていない。円換算推計は保存済みECB参考値（2026年11月30日、USD 1 = JPY 159.638333027355）を使用する。税・決済手数料は含まない。請求実額は **UNRECONCILED（未照合）**、Provider残高は **UNKNOWN**。

## オフライン検証と版

製品・評価器・fixture・価格の変更はない。PRのコード・テスト568ファイルのSHA256 `72741001fe94ed378091bd9cb2772421981c80429790b2a8c99f4839f92db168` が既存証跡と一致し、package／lockfileも基準mainから不変、導入依存関係の検査は成功した。依存関係の更新は行っていない。

今回のNodeはv24.19.0、npmは11.9.0（元の全体検証記録はNode v24.22.3）。プロセスからProviderキーを除き、外部fetch／HTTPを遮断して次を実行した。

| 検証 | 結果 |
| --- | --- |
| `npm run typecheck` | 成功 |
| `npm run build` | 成功 |
| `npm run test:mem3-eval` | 118件成功、失敗0 |
| `test/gemini-model-{provider,pricing,settings}.test.ts` | 24件成功、失敗0 |

142件はmock／オフライン検証であり、実モデルの品質確認ではない。[既存の全体2,704件成功の記録](benchmarks/map-gemini-model-support.json)は保存し、同じコード・依存関係に対する全体回帰は繰り返していない。

datasetは `mem3-ja-v1.0.0`（60件、dev40／heldout20）、rubricは `mem3-rubric-v1.0.0`、scorerは `mem3-scorer-v2`。dataset・split・採点規則・実装・価格のhashは機械可読記録の `preflight` に保存した。campaign ID／plan hashは未作成のためnull。

## 証跡と実行開始に必要な条件

安全な要約はこの文書と [JSON](benchmarks/map-gemini-dev-smoke-results.json) を同じPRへ保存する。生のオフライン検証ログ・探索記録は `/workspace/Multi-agent-Platform/work/pr44-dev-smoke-20261202/`、そのbundleは `/workspace/work/mem3c-evaluation/pr44-preflight-20261202.tar.gz` に保存した。

bundle SHA256：`a8d3634d1e1ca6b37f057fb3c81fbc8fc8107565481eeff8e72d0c686ae7ce5a`。

これらは作業環境内の保存物であり、従来の永続保存先への復元完了を意味しない。元live台帳のbackupと永続保存先への戻しは、実体と保存先の特定後に行う。今回のlive artifactは存在しない。

開始条件は元live台帳と関連記録の所在確認である。過去支出・予約・停止／再開・heldout履歴・lock所有を確認し、停止した状態のbackupを保存してから、実体を `MAP_EVAL_LEDGER_DIR` に設定する。出力先はcheckout外かつ台帳と包含関係のない新規パスとする。空の台帳を新設する判断は本記録では行わない。キーの再提出や課金の再承認は不要。

台帳の出所・backup・残予算を確認後、次の順に実行する。`--budget-jpy` は指定しない。既存の今回用planが見つかった場合は新規作成せず、台帳とのbindingとcheckpointを調べる。

```bash
set -eu
test -n "$MAP_EVAL_LEDGER_DIR"
test -f "$MAP_EVAL_LEDGER_DIR/evaluation.json"
test -n "$MAP_EVAL_OUTPUT_DIR"
test ! -e "$MAP_EVAL_OUTPUT_DIR/plan.json"
npm run eval:mem3 -- plan --mode live --model gemini-3.8-flash \
  --thinking-level low --max-output-tokens 8192 \
  --prices test/fixtures/mem3-eval/pricing-gemini-3.8-flash-2026-12-01.json \
  --ledger-dir "$MAP_EVAL_LEDGER_DIR" --output "$MAP_EVAL_OUTPUT_DIR" --scope dev-smoke
npm run eval:mem3 -- run --mode live --plan "$MAP_EVAL_OUTPUT_DIR/plan.json" --through S1
```

実台帳にstopがある場合は原因を解消して既存の `resume --ack` を用いる。S1のモデル版・完全なUsage・出力・予約・停止状態を確認してから同じplanのS2へ進む。完了M01や結果不明attemptを再送しない。実出力が得られた後は、外部送信なしで次を実行し、templateと原文を照合して `agent_review` 注釈を作る。

```bash
npm run eval:mem3 -- score --plan "$MAP_EVAL_OUTPUT_DIR/plan.json"
# 保存済み回答・resolvedGold・供給原文を確認し、annotations/ に注釈を作成した後：
npm run eval:mem3 -- score --plan "$MAP_EVAL_OUTPUT_DIR/plan.json" --annotations "$MAP_EVAL_OUTPUT_DIR/annotations"
npm run eval:mem3 -- report --plan "$MAP_EVAL_OUTPUT_DIR/plan.json"
```
