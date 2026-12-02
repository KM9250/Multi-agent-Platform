# Gemini 3.8 Flash dev-smoke：S1通信結果不明による停止

更新：2026年12月2日 09:40（日本時間）。状態：**一部実施・PAUSED**。

指示書v1.1の第4.3節に従い、保存済みの未送信記録から初回live台帳を作成し、S1のM01を開始した。回答生成の送信を1件試みたが、ProviderのHTTP応答・Usage・本文を取得できず、`TRANSPORT_OUTCOME_UNKNOWN` で停止した。未確定予約を保持し、M01の再送およびS2の5件は実行していない。

実応答モデル版・品質の確認は未完了である。S1の終了コードは0だったが、checkpointとreceiptは `PAUSED`／`NEEDS_REVIEW` のため成功として扱わない。

[機械可読結果](benchmarks/map-gemini-dev-smoke-results.json) ／ [復旧用archive（134,837 bytes）](benchmarks/artifacts/pr44-dev-smoke-20261202.tar.gz)。v1.0での送信前停止記録は [b176b7fの文書](https://github.com/KM9250/Multi-agent-Platform/blob/b176b7f867086058ba15f980bff2faf918de2e9a/docs/map-gemini-dev-smoke-results.md) に残る。現在は台帳の不存在を停止理由としていない。

## 対象と初回台帳

| 項目 | 実行した条件 |
| --- | --- |
| PR／ブランチ | [#44](https://github.com/KM9250/Multi-agent-Platform/pull/44)／`codex/gemini-model-support` |
| 実行コードcommit | `b176b7f867086058ba15f980bff2faf918de2e9a`（指定8a576aeから文書のみ追加） |
| モデル／Thinking／出力枠 | `gemini-3.8-flash`／`low`／8,192 |
| 期待する応答モデル版 | `gemini-3.8-flash` の完全一致 |
| 評価範囲 | `dev-smoke`、baseline／dev、Memory lexical、Decision／Workerなし |
| 評価ID | `MEM-3C-2026-12-01` |
| campaign ID | `67a8d047-0bf9-4a08-b6e1-12c1cee8eb42` |
| 実施日時 | S1コマンド：2026-12-02 09:33:17–09:33:20 +09:00 |
| 実行環境 | 既存MAP Cloud環境、Node v24.19.0、npm 11.9.0 |

初回作成の根拠は、PR #43の `apiCosts`（有料送信・累積実費・不明呼出し・保持予約がすべて0）、`price-preflight.json` の `paidRequests: 0`、既存offline検証・PR #44検証・直前のpreflightの実Provider送信0件である。根拠ファイルのhashと判断を `ledger-initialization-note.json` に保存した。synthetic/mock台帳のコピーや手書きJSONによる初期化は行っていない。

通常の `plan --mode live --ledger-dir …` で作成し、`mode: live`、評価ID、初期units／transportsが空、stopなし、保持予約0、暫定上限1,000円を確認した。より低い明示予算は確認されず、`--budget-jpy` は指定していない。S1前のsnapshotも保存した。これは過去支出のリセットではなく、未送信記録に基づく初回作成である。

今後共通使用する台帳と今回の出力先は、checkout外の別ディレクトリである。

```text
共通live台帳：/workspace/work/mem3c-evaluation/ledger/live/evaluation.json
campaign：/workspace/work/mem3c-evaluation/campaigns/pr44-dev-smoke-20261202
初期snapshot：/workspace/work/mem3c-evaluation/backups/pr44-dev-smoke-20261202-before-S1
```

## S1の観測と停止

`GenerationCoordinator.accept → execute → receipt` を通り、AI Memory検索、Contextの組み立て、費用予約、生成adapterのdispatchまで進んだ。台帳にはgeneration transport 1件が記録されている。

- call ID：`5613a992-7436-43df-8fb6-a203b5b625e0`
- Run ID：`0f933641-937c-4cc9-8de9-9da682c79eb6`
- transport時刻：`2026-12-02T00:33:20.374Z` → `2026-12-02T00:33:20.408Z`
- 台帳：`OUTCOME_UNKNOWN`、stop：`TRANSPORT_OUTCOME_UNKNOWN`
- receipt：`NEEDS_REVIEW`、`PROVIDER_OUTCOME_UNKNOWN`
- HTTP status、modelVersion、response ID、finish reason、Usage、計算費用：未取得／null

保存されたanswerの空文字は、モデルが空回答を返した証拠ではない。`providerOutputs` は空で、Providerが要求を受け取ったかも未確認である。認証拒否・残高不足・クォータ制限とは判定していない。予約・停止状態を維持したまま終了している。

## ケース別品質と分母

| 段階 | Case | 分類 | 実行結果 | 品質判定 |
| --- | --- | --- | --- | --- |
| S1 | M01 | Memory | 送信結果不明、NEEDS_REVIEW | 保留 |
| S2 | A01 | Archive | 未実行 | 未測定 |
| S2 | D01 | 日付 | 未実行 | 未測定 |
| S2 | C01 | 訂正 | 未実行 | 未測定 |
| S2 | I01 | 情報不足 | 未実行 | 未測定 |
| S2 | S01-1 | Summary initial | 未実行 | 未測定 |

予定6、完了0、失敗状態1、未実行5、送信結果不明1、意味採点完了0、意味判定保留1。失敗状態1件に結果不明1件が含まれ、別々の2件ではない。heldout実行は0件。

M01について保存済みartifactをオフラインで採点し、原文と供給Contextを `agent_review` で確認した。

- Memory Recall@5：**1/1**。通常検索はlimit 5、実際の2枠の1位に正解Sourceが出現。methodsはlexical。
- 必要原文の供給：**1/1**。承認済みMemoryのUTF-16範囲 `[16, 50)` にある「灯台の配布箱は1便あたり24箱を上限とする。25箱以上は翌便へ回す。」を、検索原文として送信用Contextに組み込んだ。Providerでの受信完了は未確認。
- nDCG@10：**未観測**。停止後の診断検索は実行されていない。
- 回答・引用：**判定保留**。事実・禁止断定・応答の注釈を `REVIEW_REQUIRED` のまま保存し、未取得の回答を正答・誤答・欠落とは判定しない。
- M01のSummary：`NO_ELIGIBLE_HISTORY`。S01-1は未実行のためSummary品質は未測定。

M01の停止までのE2Eは739.780385 ms、fixture準備等を含め1,407.400373 ms。成功回答のレイテンシではなく、1件の失敗試行から安定したp95も示せない。モデル採用判断、Summary off／autoの費用効果、モデル間優劣の根拠は得られていない。

## 費用と保持予約

すべて「円換算推計」であり、請求実額は未照合（`UNRECONCILED`）、Provider残高は `UNKNOWN`。

| 段階 | 状態 | 確認済み追加推計 | 確認済み累積推計 | 不明呼出し | 保持予約 | 利用可能予算 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| S0 | COMPLETED | 0円 | 0円 | 0 | 0円 | 1,000円 |
| S1 | PAUSED | 0円 | 0円 | 1 | 319.276667円 | 680.723333円 |
| オフライン採点・集計 | COMPLETED | API費用0円 | 0円 | 1 | 319.276667円 | 680.723333円 |
| S2 | 未実行 | 追加送信なし | — | — | — | — |

**確認できた費用推計0円＋未確定予約319.276667円**であり、合計請求額0円という結果ではない。S1のUsageと `actual_cost_micros` はnullのまま保持する。

通常回答のdispatchは1件。Summary・Decision・Worker・query embedding・document embedding・有料診断・judgeのdispatchは0件。今回の実環境の全体上限は暫定1,000円。次ケースの予約必要額319.276667円を数値上確保できても、S1の完了条件が未成立なのでS2へは進めない。

個別Provider callのHost予約は31,514 micro-USD（円換算5.030843円）。評価全体では保守的なRun／診断単位の319.276667円を保持している。差額314.245824円も解放していない。この予約額は請求額の予測ではない。

価格版：`google-standard-gemini-3.8-flash-2026-12-01-ecb20261130-v1`、通貨USD。生成の100万token当たり入力0.75／出力（Thinking含む）3.75／cached入力0.075 USD。保存済みの有効期限 `2026-12-31T00:00:00Z` 内で実行した。

円換算は保存済みECB参考値（2026年11月30日、USD 1 = JPY 159.638333027355）。税・決済手数料は含まない。旧価格・為替snapshot、heldout履歴、planのhashは変更していない。

## 事後の接続診断

同じホストのルートURLへ、キーを付けないGETを3回行った。生成・Embedding・認証テストの追加送信ではない。

| クライアント | 結果 |
| --- | --- |
| Node v24.19.0標準fetch（S1と同じproxy opt-in未設定） | `TypeError`、cause code `EAI_AGAIN` |
| curl（既存proxy設定を継承） | HTTP 404 |
| Node fetch＋`NODE_USE_ENV_PROXY=1` | HTTP 404 |

この環境ではNodeのfetchで既存proxyを使う明示設定が必要と分かった。404はルートURLでのHTTP接続確認であり、モデルやキーの利用成功を示さない。proxy変数・CA設定を保持し、TLS検証は無効化していない。

S1本体のthrow原因コードは既存observerに保存されていない。事後の `EAI_AGAIN` だけで元attemptを未送信と証明したり、費用0へ確定したりできない。S1の台帳・停止・予約は変更せず、自動再送していない。後続のlive実行が認められる場合は、同じCloud／Node環境で `NODE_USE_ENV_PROXY=1` を明示する。

## 検証と証跡

製品コード・評価器・fixture・Gold・採点規則・価格の変更はない。コード・テスト568ファイルのSHA256は既存の `72741001fe94ed378091bd9cb2772421981c80429790b2a8c99f4839f92db168` と一致する。直前の型チェック・build・142件（評価器118＋モデル対応24）の成功記録と、実装時の全体2,704件の成功記録を引き継ぎ、同じ全体回帰を再実行していない。

今回追加で確認したのは、初回台帳・planの値、保存済みreceipt／transport、オフラインscore／report、採点前後の台帳hash不変、3つのSQLiteのWAL checkpointと `integrity_check`、archiveの全ファイルhashと秘密情報非包含である。採点とreportはProviderキーを除去し、外部通信を遮断して実行した。

dataset `mem3-ja-v1.0.0`、rubric `mem3-rubric-v1.0.0`、scorer `mem3-scorer-v2`、report `mem3-report-v3`。主要hashは次のとおり。

| 対象 | SHA256 |
| --- | --- |
| plan | `24f36d1986c873b14e1e4e4cc1499bd5b22723480c1aa7f782a811ae7221e9ee` |
| 実装 | `0b3b1e8c9241e8d0a95215eac411214fe6aede691e72f040a01b0d9d51ef3075` |
| dataset | `f1d235f1163aff3a7e642cbcf0de778395328bcc5e26fd122acdb22bd65b3950` |
| 価格 | `8084c0e9aeecc7176bfbe8148d91110ab2dd45bf5f688e4ecad5f114d830b1c1` |
| 復旧用archive | `1db15fae7fde819ceed8fc86589e79e4a876d8b3757220ff8907fa3ecdfd0dcf` |

split・rubric・各artifact・注釈・receiptを含む詳細hashは機械可読結果とarchive内のmanifestに保存した。archiveには共有台帳、campaign全体、初期snapshot、実行ログ、閉じてcheckpoint済みの評価DB／Vaultを含む。全原資料は架空fixtureで、認証account／sessionテーブルは空、APIキー・認証ヘッダー・実課金アカウント識別情報は含めていない。

Gitのarchiveは持ち出し・復旧用の保存先であり、独立した支出台帳ではない。元のlive台帳とcampaignは上記の絶対パスにも保持している。次回はこの同じ台帳を引き継ぐ。新しい台帳の初期化、初期snapshotへの巻き戻し、backupコピーからの別worker起動は行わない。

## 再集計と再開条件

保存済み出力の再集計は外部Providerを呼ばない。

```bash
export MAP_EVAL_OUTPUT_DIR=/workspace/work/mem3c-evaluation/campaigns/pr44-dev-smoke-20261202
npm run eval:mem3 -- score --plan "$MAP_EVAL_OUTPUT_DIR/plan.json" --annotations "$MAP_EVAL_OUTPUT_DIR/annotations"
npm run eval:mem3 -- report --plan "$MAP_EVAL_OUTPUT_DIR/plan.json"
```

実測再開には、元の不明attemptの照合とS1の完了条件を満たす必要がある。現指示は結果不明attemptの再送を禁止しているため、proxy設定が分かったことだけを理由にM01の再試行やS2への進行はしない。単に `resume --ack` でstopを消してもS1の成功確認にはならない。照合できない場合、再試行方針を変えるには後続の明示指示が必要になる。

現在の停止理由は `TRANSPORT_OUTCOME_UNKNOWN`。キーの再提出や予算引き上げを解決策として求めていない。復旧時はarchiveのmanifestを検証し、元のパスと新しい台帳が存在しないこと、worker停止を確認してから戻す。保存planのpath／hashや結果不明記録を手修正して通過させない。
