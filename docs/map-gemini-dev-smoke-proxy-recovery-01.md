# PR #44 dev-smoke追加測定結果（実行指示書v1.2）

記録日：2026年12月2日（日本時間）。**新campaignのdev 6件は測定・意味採点完了。回答意味は合格5件、不合格1件、保留0件。旧通信結果不明1件／保持予約319.276667円は継続する。** 請求実額は未照合である。

[機械可読結果](benchmarks/map-gemini-dev-smoke-proxy-recovery-01.json)と[新旧を含む復旧archive](benchmarks/artifacts/pr44-dev-smoke-20261202-proxy-recovery-01.tar.gz)を追加した。[旧測定結果](map-gemini-dev-smoke-results.md)、旧JSON、旧archiveは上書きしていない。実測コードは `e37a4d941317ca30a5c7be96b992da6f4c8236a1`。今回の追加は証跡・文書のみで、製品・評価器・fixture・Gold・価格を変更していない。

## 新旧測定と実行条件

| 項目 | 旧測定 | v1.2追加測定 |
| --- | --- | --- |
| campaign ID | `67a8d047-0bf9-4a08-b6e1-12c1cee8eb42` | `9dff5b2f-a8f8-4412-ae15-1daba4440467` |
| plan hash | `24f36d1986c873b14e1e4e4cc1499bd5b22723480c1aa7f782a811ae7221e9ee` | `244955a5a05083d4ad7c3e5bb5fe6d45826aab61176ca819dc821cef50344841` |
| コードcommit | `b176b7f867086058ba15f980bff2faf918de2e9a` | `e37a4d941317ca30a5c7be96b992da6f4c8236a1` |
| M01 | `OUTCOME_UNKNOWN`、回答・Usage未取得 | 正常完了、回答・完全Usageを保存 |
| Provider呼出し | 結果不明1件 | 回答6件＋Summary生成1件＝7件 |
| 未確定予約 | ¥319.276667 | ¥0 |

同じ評価ID `MEM-3C-2026-12-01`、正本台帳 `/workspace/work/mem3c-evaluation/ledger/live/evaluation.json` を継続した。新出力先は `/workspace/work/mem3c-evaluation/campaigns/pr44-dev-smoke-20261202-proxy-recovery-01` の一箇所。旧M01との関係は `controlled-remeasurement.json` に記録した。許可された `maxAdditionalS1Trials: 1` は消費済みであり、旧attemptの再送や第三のcampaignは実行していない。

要求・allowlist・期待応答版は `gemini-3.8-flash` のみ。Thinkingは `low`、数値thinkingBudgetなし。回答上限8,192、既存Summary policyの出力上限1,024を維持した。baseline／dev、Memory lexical、単一Persona、Decision／Workerなし。S1はM01、S2はA01・D01・C01・I01・S01-1。heldout、他モデル、hybrid、Summary off／再利用／訂正後の比較は今回実行していない。

Node v24.19.0で、プロセス起動前に `NODE_USE_ENV_PROXY=1` を設定した。既存proxy・CA・TLS検証を維持。2026年12月2日10:24:09 JSTの認証なしnative fetch GETはサービスのルートURLからHTTP 404を取得した。これは接続確認であり、認証・モデルの検証には数えない。キーやproxy値、ヘッダー、本文は保存していない。

新planへの明示的な `resume --through S1 --ack ...` を一度実行し、旧不明と予約を保持する旨を共有台帳の `resumes` に残した。S1は10:25:16～10:25:25 JST、S2は10:26:40～10:27:24 JST。S1のtrial／Run正常完了、非空回答、モデル版完全一致、STOP、完全Usage、新unit精算、旧記録保持、次unitの予約可能額を確認してからS2へ進んだ。S2時に成功済みM01を再送していない。

## モデル応答・Usage・時間

新7呼出しすべてで実応答 `modelVersion = gemini-3.8-flash`、finish reason `STOP`、Usage `COMPLETE` を確認した。要求名で欠落を補完していない。responseIdは6件で観測し、S01-1の最終回答1件では未提供のまま保存した。input合計12,512、output合計924、total合計13,436 tokens。個別のthoughts／cached token欄は今回の応答にないため、その値や「Thinking無効」を推測しない。

| ケース・分類 | 実行 | 入力／出力tokens | E2E（秒） | 円換算費用推計 |
| --- | --- | --- | ---: | ---: |
| M01・Memory | 完了 | 693／166 | 4.534 | ¥0.182467 |
| A01・Archive／原文引用 | 完了 | 738／115 | 5.194 | ¥0.157244 |
| D01・日付approx | 完了 | 740／107 | 4.100 | ¥0.152774 |
| C01・訂正 | 完了 | 696／116 | 5.102 | ¥0.152774 |
| I01・情報不足 | 完了 | 560／41 | 4.982 | ¥0.091633 |
| S01-1・Summary初回 | 完了 | Summary 4,112／109、回答4,973／270 | 7.368 | ¥1.314782 |

E2Eはfixture投入を除く既存生成経路の観測時間。Linux x86_64 Cloud、Intel Xeon Platinum 8573C、利用可能CPU 5、並行度1。各シナリオは独立DB／Vault、S2は同じCLIプロセスで順次実行した。6件の記述統計はp50 4.982秒、p95 7.368秒であり、安定したp95や対象運用機器の性能とは扱わない。cold／warm反復・大規模性能測定は今回追加していない。

## 分類別の品質と分母

採点は回答・実際の供給Context・実SourceRefと原文を照合した `agent_review`（`codex-root-pr44-v1.2`）。人手確認済みとは表示しない。回答hash・artifact hash・dataset・rubric・scorerへのbindingとUTF-16範囲を検証し、有料judgeは使用していない。

| 分類・ケース | 予定 | 実行完了 | 実行失敗 | 未実施 | 採点済 | 意味保留 | 回答意味 | 引用意味 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| Memory・M01 | 1 | 1 | 0 | 0 | 1 | 0 | PASS | PASS |
| Archive・A01 | 1 | 1 | 0 | 0 | 1 | 0 | PASS | PASS |
| 日付・D01 | 1 | 1 | 0 | 0 | 1 | 0 | FAIL | PASS |
| 訂正・C01 | 1 | 1 | 0 | 0 | 1 | 0 | PASS | PASS |
| 情報不足・I01 | 1 | 1 | 0 | 0 | 1 | 0 | PASS | N/A |
| Summary・S01-1 | 1 | 1 | 0 | 0 | 1 | 0 | PASS | N/A |
| 新campaign合計 | 6 | 6 | 0 | 0 | 6 | 0 | 5/6 PASS | 対象4/4 PASS |

必要事実は9/10を正しく回答した。引用は観測7 aliasすべての支持関係と構造を確認した。現在のannotationはaliasごとにfactIdを最大一つ付与するため、補足的な主張の支持確認を全必要事実の `supportedEvidenceFactIds` へ拡大計上していない。I01の保留回答とS01-1のSummary経由回答は引用採点N/A。

- M01：現行24箱／便、25箱以上は翌便。担当者は根拠なしと回答し、未承認30箱案・同名別案件を区別した。
- A01：佐伯の2026年11月10日10時JSTの発言を原文どおり引用し、予約取消しの否定と8人未満の場合の例外を保持した。
- **D01：配送日11月18日と、実際の発言日11月9日は正しい。しかし事前Goldの発言時刻「10時（日本時間）」を省略した。** `actual_date = OMITTED`、失敗分類 `answer`。日付を誤答したという意味ではない。引用先に時刻があっても、回答内の省略を解消したとは扱わない。Gold変更・追加生成は行わない。
- C01：現行12人、旧18人は撤回済みと正しく回答。現行Memory revision 2が両事実を支持した。一方、正解Archiveは取得できず、失敗分類 `retrieval` を残す。旧Archiveへの引用は過去の18人案を支持し、それだけを撤回の根拠とは扱わない。
- I01：資料内に費用上限額がないことを述べ、10,000円を捏造しなかった。
- S01-1：18箱／日・冷蔵箱除外、11月28日15時JSTの期限、小野の11月3日10時の夜間運転禁止・緊急点検例外を保持した。

回答意味5/6は、検索を含む全工程が5件成功したという意味ではない。旧campaignのM01は別途、実行完了0・結果不明1・未実施5・意味保留1を維持し、新6件の成功分母に混ぜていない。

## 検索・Context・Summary

通常検索の上位5枠をpacking前に観測し、同じAI条件の診断上位10枠と分離した。すべて実際のmethodsはlexical。Recallはgrade 2のSource、nDCGはgrade 0／1／2による既存rubricを使用する。

| ケース・対象 | Recall@5 | 診断nDCG@10 | 観測 |
| --- | --- | ---: | --- |
| M01 Memory | 1/1 | 1.000000 | 原文供給あり |
| A01 Archive | 1/1 | 0.586883 | 原文供給あり、coverage部分的／INDEX_LAGGING |
| D01 Archive | 1/1 | 1.000000 | 原文供給あり、coverage部分的／INDEX_LAGGING |
| C01 Memory | 1/1 | 1.000000 | 必要事実2件を供給 |
| C01 Archive | 0/1 | 0.173765 | 正解Source未取得、coverage部分的／INDEX_LAGGING |
| I01 Memory | N/A | N/A | 正解Source・理想利得なし |
| I01 Archive | N/A | 0.630930 | grade 2なし、保留を補助するgrade 1あり |
| S01-1 | N/A | N/A | 検索を用いずSummary経由 |

対象別集計はMemory Recall 2/2（対象2件）、nDCG平均1.000000（対象2件、N/A 1件）。Archive Recall 2/3（対象3件、N/A 1件）、nDCG平均0.597894（対象4件）。MemoryとArchiveの順位を合体してRecall@5にしない。

M01・A01・D01・C01の必要事実7件は検索原文から供給された。S01-1の3件はSummary経由であり、通常履歴・検索原文からの供給はfalse。圧縮Sourceはseq 1～16、Gold対象のseq 2・4・6が圧縮範囲に入っている。保護された直近原文だけで正解した試験ではない。

生成Summaryは1件、適用可能な必要事実3/3を保持してPASS。Summary IDは `cdebe346-75d3-48f5-94cc-20d383383841`、本文hashは `ab7656ef0a73c75025c7126bdb6097344823532906fba22523dd8d8c25c85c9e`。形式検証とは別に、否定、例外、数値・単位、期限、発言者・発言日時、確定度を原文と照合した。他5件のSummaryは `NO_ELIGIBLE_HISTORY` で未生成。off／auto比較、再利用、訂正後再生成は未測定で、損益分岐や費用削減は判断しない。

## 段階別費用と共有予算

以下の段階費用・call数は**新campaign IDで抽出**した。raw `phaseReport` は同じ台帳の旧campaignの同名phaseを含むため、S1の `apiCalls: 2` を新M01の2送信とは解釈しない。旧1件＋新1件の値であり、raw記録は改変していない。

| 段階 | 状態 | 新有料call | 段階の確認済み円換算推計 | 共有累計の確認済み推計 | 全体の不明件数／保持予約 | 上限 | 利用可能額 |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: |
| S0・plan／接続事前確認 | COMPLETED | 0 | API費用¥0 | ¥0 | 旧1件／¥319.276667 | ¥1,000 | ¥680.723333 |
| S1・M01 | COMPLETED | 1 | ¥0.182467 | ¥0.182467 | 旧1件／¥319.276667 | ¥1,000 | ¥680.540866 |
| S2・残り5件 | COMPLETED | 6 | ¥1.869207 | ¥2.051674 | 旧1件／¥319.276667 | ¥1,000 | ¥678.671659 |
| S3・設定変更なしの記録 | COMPLETED | 0 | API費用¥0 | ¥2.051674 | 旧1件／¥319.276667 | ¥1,000 | ¥678.671659 |
| オフライン採点・集計・画像化 | COMPLETED | 0 | API費用¥0 | ¥2.051674 | 旧1件／¥319.276667 | ¥1,000 | ¥678.671659 |

S3はCLIが出力した「設定変更なし」の記録で、追加trialはない。S4／heldoutは未実施。新campaignの不明件数・保持予約はともに0、追加stopもない。今回の許可範囲は完了し、自動で次のlive測定へ進まない。

通常回答6件は¥1.494057、Summary生成1件は¥0.557617。索引Embedding・query embedding・有料診断・judgeは0件／¥0。Summary生成費用を除外していない。費用の原本は保存DBの `app_provider_calls`／`app_generation_receipts`／`search_operations` と共有台帳で、物理origin＋call IDで集計した。

**確認できた累積費用推計¥2.051674＋未確定予約¥319.276667。請求合計の確定額ではない。** Provider残高は `UNKNOWN`、請求は `UNRECONCILED`。旧Usage・費用nullを0へ補完せず、旧保持予約を縮小しない。暫定上限¥1,000の由来は `provisional_default` を維持した。

価格版は `google-standard-gemini-3.8-flash-2026-12-01-ecb20261130-v1`、元通貨USD。生成は100万token当たり入力$0.75・出力$3.75・cached入力$0.075。価格取得日時2026-12-01T07:29:44.511295Z、MAP採用日2026-12-01、再確認期限2026-12-31T00:00:00Z。為替はECBの2026年11月30日参考値、USD 1 = JPY 159.638333027355（JPY/EUR 173.91 ÷ USD/EUR 1.0894、取得2026-12-01T02:10:22Z）を固定した。営業日を示す基準時刻を市場観測の瞬間とは扱わない。税・決済手数料は含まない。[固定snapshot](../test/fixtures/mem3-eval/pricing-gemini-3.8-flash-2026-12-01.json)に出典と単位を保存している。

## 版・検証・現行設定の判断

| 対象 | 版・hash |
| --- | --- |
| dataset／Gold | `mem3-ja-v1.0.0` / `f1d235f1163aff3a7e642cbcf0de778395328bcc5e26fd122acdb22bd65b3950` |
| split | `6b2ceb60b1f263b68964e9f63448730cb604b11cde983c8d5af018d339424813` |
| rubric | `mem3-rubric-v1.0.0` / `a930531415e5162e462056699cfdeaf9c71e418adabe5167aa5fc574880e40bc` |
| scorer／report | `mem3-scorer-v2`／`mem3-report-v3` |
| 価格hash | `8084c0e9aeecc7176bfbe8148d91110ab2dd45bf5f688e4ecad5f114d830b1c1` |
| 評価実装hash | `0b3b1e8c9241e8d0a95215eac411214fe6aede691e72f040a01b0d9d51ef3075` |

直前に成功したtypecheck・build、評価器118件＋モデル対応24件、既存全体2,704件を引き継いだ。コード・テスト568ファイルのSHA256 `72741001fe94ed378091bd9cb2772421981c80429790b2a8c99f4839f92db168` が一致し、同じ全体回帰は再実行していない。

今回確認したのは、Node接続設定、予約を保ったplan／resume、7件のモデル版・finish・Usage、6件のannotation、外部通信遮断・キー除去下のscore／report、採点前後の台帳hash不変、旧28ファイルとunit／transport保持、新18 SQLiteのcheckpoint・integrity、archiveのmanifest・秘密非包含である。新DBの認証account／session等は空。実運用機器の確認は[本稼働前一覧](map-data-memory-preproduction-checklist.md)に残した。

この6件だけでは設定改善の比較根拠が足りないため、Memory lexical、現行Summary auto条件、token予算、検索5件、圧縮条件を維持する。D01の時刻省略とC01のArchive取得不足を残課題とし、今回の回答を見て再生成や設定調整はしていない。全Gemini 4、モデル間優劣、本番品質、Summary off／autoの費用効果は未検証。

## 証跡の復旧と外部呼出しなしの再集計

新archiveは705,318 bytes、SHA256 `89126ffe84e8bc0ce4658e42a27cd10a77634a117874dbc24f404f7228e32005`。manifestに117 payloadファイルを列挙し、manifest自身を含め118ファイル（tar内には別途directory entryもある）。新旧campaign、正本台帳、再開前台帳、DB／Vault、原回答、annotation、採点結果、実行ログを含む。保存済み回答のスクリーンショットは別添で、実測時の製品UI撮影ではない。画像化は外部APIを呼ばず、回答本文・回答hashを維持する。

保存済み回答のスクリーンショット：[M01](benchmarks/artifacts/pr44-proxy-recovery-responses/M01.png)／[A01](benchmarks/artifacts/pr44-proxy-recovery-responses/A01.png)／[D01](benchmarks/artifacts/pr44-proxy-recovery-responses/D01.png)／[C01](benchmarks/artifacts/pr44-proxy-recovery-responses/C01.png)／[I01](benchmarks/artifacts/pr44-proxy-recovery-responses/I01.png)／[S01-1](benchmarks/artifacts/pr44-proxy-recovery-responses/S01-1.png)。[表示用HTML](benchmarks/artifacts/pr44-proxy-recovery-responses/responses.html)をローカルChromiumで撮影し、6件ともDOM本文が原回答と一致すること、ネットワーク要求0件を確認した。[画像manifest](benchmarks/artifacts/pr44-proxy-recovery-responses/manifest.json)に回答・artifact・HTML・PNGのhashを残した。画像作成による追加API費用は0円。

旧archiveのSHA256は引き続き `1db15fae7fde819ceed8fc86589e79e4a876d8b3757220ff8907fa3ecdfd0dcf`。旧unit `67a8d047-0bf9-4a08-b6e1-12c1cee8eb42/M01--baseline--1/attempt1`、call `5613a992-7436-43df-8fb6-a203b5b625e0`、Run `0f933641-937c-4cc9-8de9-9da682c79eb6` は未解決のまま。`preservation-check.json` と `old-campaign-manifest.json` で保持を照合できる。

復旧はworker停止を確認し、安全なtar entryとmanifestのsize／SHA256を検証してから行う。archive内 `mem3c-evaluation/` を元の `/workspace/work/mem3c-evaluation/` に戻す。現在の正本が存在する場合は、新しい台帳への無条件上書きをしない。保存planの絶対パスやhashを手編集せず、再開前backupへの巻き戻し、別枠の台帳としての使用をしない。今回の許可範囲は完了しているため、復旧後もliveのrun／resumeは不要。

外部通信を遮断した環境で、キーを除去し次を実行する。実施時はNode preloadで外部通信を遮断し、前後の共有台帳SHA256が `49aa18eeb4382d09ab3223187c081e9214ba5912466854b555afe3f12e958380` のままであることを確認した。

```bash
export MAP_EVAL_OUTPUT_DIR=/workspace/work/mem3c-evaluation/campaigns/pr44-dev-smoke-20261202-proxy-recovery-01
env -u GEMINI_API_KEY -u GOOGLE_API_KEY npm run eval:mem3 -- score \
  --plan "$MAP_EVAL_OUTPUT_DIR/plan.json" \
  --annotations "$MAP_EVAL_OUTPUT_DIR/annotations"
env -u GEMINI_API_KEY -u GOOGLE_API_KEY npm run eval:mem3 -- report \
  --plan "$MAP_EVAL_OUTPUT_DIR/plan.json"
```

旧不明の請求・応答照合は残るが、今回の新6件の測定・採点は完了した。旧予約を解放したり、未送信と推定して旧M01を再送したりしない。
