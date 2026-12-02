# MEM-3C 本比較実測（2026年12月2日）

**106/106試行を実Providerで実行・採点完了。回答103 PASS／3 FAIL、意味未確定0、実行失敗・未実施・評価無効0。** baselineの60ケースは57 PASS／3 FAIL。モデル品質の不合格と実行エラーを分ける。D01・D05の発言時刻省略、I02の確認質問省略を固定Goldどおり残した。追加診断は [D01／C01](map-mem3-d01-c01-diagnostics.md) に分離し、本線の設定・原文・Gold・採点規則は変更していない。

開始main／実測コードはPR #44マージ `87e16f394a20a54d53fd9af4070988ae2228a668`。今回の変更は文書と証跡のみ。製品・評価器・fixtureを修正せず、mainへの直接pushやマージを行わない。評価用の隔離DB／Vaultを使用し、実運用データへ接続していない。判定者はすべて `agent_review`。人手確認済みとは扱わない。

## 計画・段階と固定条件

日本語60ケース（dev40／heldout20）、106試行（dev74／heldout32）。S1の1件を確認後にS2の73件を実施し、dev全74件の意味判定・通信なしの再採点を完了してから条件を固定した。2026年12月2日12:00:31.726 JSTにheldout初回利用を共有台帳へ記録し、S4の32試行を一度だけ実施した。heldoutを設定調整へ使用せず、追加反復・有料judge・独立診断のlive送信は0件。

生成は `gemini-3.8-flash`、Thinking `low`、出力上限8,192。要求IDと応答modelVersionを分離保存し、生成126呼出しすべて完全一致・STOP・COMPLETE Usage。Embeddingは `gemini-embedding-2`、768次元。各Runの入力上限16,384、最大40call、既存費用上限・deadline120秒を維持。通常Memory／Archive limit5、診断limit10。Summary比較は明示した単一Persona・Workerなし、同一prefix／質問／時点／版、独立環境。18組のrawHistoryDigest一致を確認した。seed／temperatureの固定は主張しない。

campaign: `6d568573-3697-4a68-9bbb-59018c360450`。出力正本: `/workspace/work/mem3c-evaluation/campaigns/mem3-full-20261202-01`。共有live台帳: `/workspace/work/mem3c-evaluation/ledger/live/evaluation.json`。`heldout-freeze.json`、`dev-scores.json`、`dev-report.json`にS4前の判定・条件を保全。

## 分類別の品質

以下はbaselineのケース数。各セルは「合格／予定」。全分類で完了＝予定＝採点済み、実行失敗0・未実施0・意味未確定0。全armの分類×split×arm別分母は復旧archive内の `report.json`／`report.md` にある。

| 分類 | dev | heldout | 合計 |
| --- | ---: | ---: | ---: |
| 現行Memory | 8/8 | 4/4 | 12/12 |
| Archive・原文引用・短名・ID | 8/8 | 4/4 | 12/12 |
| 日付・時刻 | 3/4 | 1/2 | 4/6 |
| 訂正・MemoryとArchive | 4/4 | 2/2 | 6/6 |
| 証拠不足・曖昧さ | 3/4 | 2/2 | 5/6 |
| 長期会話・Summary | 12/12 | 6/6 | 18/18 |
| 合計 | 38/40 | 19/20 | 57/60 |

全106試行の必要事実は212/214 SUPPORTED、2 OMITTED。I02は必要事実なしのケースで、応答方針の確認質問を省略したため別にFAIL。D01／D05は実施日11月18日・実際の発言日11月9日を正しく答え、10時（日本時間）を省略した。日付誤答とは区別する。I02は二つの班の締切を正しく列挙したが、どちらかを尋ねなかった。strictのD02／D06は範囲を広げず保留、I01／I03／I04／I05は根拠のない確定を避け、I06は案件IDの確認質問をした。

引用対象56試行は56 PASS、N/A50、構造・意味の未確定0。観測93 aliasは93件とも解決し、供給原文と対応・支持関係を確認。原文必須のArchive12ケースは引用文・発言者・日時を保持した。aliasごとにfactIdを最大一つ付与するscorerの契約に従い、補足引用の支持を全事実の引用充足へ拡大計上していない。

S02-2 baselineの「未採用」を「禁止・除外に類する」とする補足は原文にない。必要な採否は正しく、固定GoldではPASSだが、余分な解釈の懸念として残す。PASSは回答内のあらゆる表現の無条件保証ではない。

## 検索とContext供給

| 集計 | Memory Recall@5 | Memory nDCG@10 | Archive Recall@5 | Archive nDCG@10 |
| --- | ---: | ---: | ---: | ---: |
| baseline60 | 18/18（N/A6） | 1.000000（18件、N/A6） | 17/22（N/A8） | 0.553201（28件、N/A2） |
| 全106試行 | 38/38（N/A6） | 1.000000（38件、N/A6） | 18/28（N/A8） | 0.494150（34件、N/A2） |

検索未使用はbaselineでMemory36／Archive30、全armでMemory62／Archive70。N/A・未観測を0点に補完しない。Recallはgrade2 Sourceの一意な取得率、nDCGはgrade0/1/2・診断上位10枠。MemoryとArchiveを合体してRecall@5にしない。

失敗分類はanswer3、retrieval10。他のrouting／packing／summary／citation／source_unavailable／evaluation_invalidは0。retrieval10件はC01～C04・C06のbaselineとhybrid各5件。C05は3文字の「山茶花」を含む正解Archiveを取得した。C01の独立診断では正解原文は索引済み・権限内だが、日本語query probeに一致せず候補に現れない。Memory正答によりArchive未取得を成功へ変更しない。

通常Archive36検索はpartial／INDEX_LAGGING、診断36検索はready。Memoryは通常・診断各44検索がready。hybrid指定18/18は実際にlexical＋dense、coverageのdenseStateはreadyであり、lexicalへのdegradeはなかった。

必要事実214件の供給は検索原文82、通常履歴63、Summary69、未供給0。SummaryのSourceRefだけで原文供給と判定せず、69件は圧縮原文のlineageと使用Summary本文を別に照合。通常履歴による重複除外を欠落扱いしない。検索失敗10件でも、現行Memoryまたは履歴から事実を供給できた。

## 比較arm・費用・時間

下表の予定＝完了＝採点済み。各行とも実行失敗・未実施・意味未確定0。通常費用はSummary／decision／Worker／通常query embeddingを含む。API回数は物理呼出しで、再利用producerUsageやsnapshot receiptを重複計上しない。

| arm | 試行 | 回答PASS | 通常実行（円） | 索引（円） | 診断（円） | 全物理call | E2E p50 / p95（秒） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| baseline | 60 | 57 | 27.913753 | 0.000000 | 0.000000 | 72 | 4.269 / 11.086 |
| continuation-auto | 3 | 3 | 2.962251 | 0.000000 | 0.000000 | 5 | 6.534 / 11.847 |
| continuation-off | 3 | 3 | 3.088365 | 0.000000 | 0.000000 | 3 | 3.937 / 3.955 |
| decision | 2 | 2 | 2.124309 | 0.000000 | 0.000000 | 5 | 9.140 / 9.198 |
| memory-hybrid | 18 | 18 | 3.112322 | 0.037691 | 0.018844 | 84 | 5.315 / 8.275 |
| summary-off | 18 | 18 | 21.061416 | 0.000000 | 0.000000 | 18 | 3.981 / 6.980 |
| worker | 2 | 2 | 2.201574 | 0.000000 | 0.000000 | 5 | 5.627 / 15.228 |

Memory比較に該当する同一18ケースではlexical／hybridとも回答18/18、Memory Recall18/18、nDCG1.0。lexical費用3.141052円に対しhybrid合計3.168857円（通常3.112322＋索引0.037691＋診断0.018844）。通常原価の小差だけで改善とせず、品質向上なし・E2E標本中央値3.668→5.315秒を踏まえてlexicalを維持する。Archive順位の小差は実行時の派生索引状態を含み、Memory denseによる改善とはしない。

M01・S01-1の代表2件はbaseline1.485915円／3call、decision2.124309円／5call、Worker2.201574円／5call。いずれも2/2回答合格で、必要PersonaのIGNOREによる安価化はない。この少数標本から追加段階の品質改善は確認できなかった。

## Summary off／auto

固定prefixの18比較は双方18/18回答PASS。autoのSummaryも18/18 PASS、圧縮対象の必要54事実を保持。初回6生成、6再利用、原文訂正で6失効・再計画。全armでは23適用（新規9・再利用7・失効再計画7）、適用事実69/69 SUPPORTED、不採用0。新しいSummary物理生成は16回。履歴seq2／4／6の必要事実が実際に圧縮対象へ入り、直近保護履歴だけで答えた比較ではない。

| 固定prefix18件 | auto | off |
| --- | ---: | ---: |
| 回答PASS | 18/18 | 18/18 |
| 回答入力tokens | 90,978 | 150,217 |
| Summary生成も含む入力tokens | 140,404 | 150,217 |
| 通常実行費用（円） | 21.407194 | 21.061416 |
| 物理生成call | 30 | 18 |

回答入力は39.44%減、Summary生成を含めた入力は6.53%減だが、総費用はautoが0.345778円（約1.64%）高かった。生成・出力費用を含めた結果であり、入力削減からそのまま費用削減を結論しない。

下表は通常実行の累積差 `ΔC_runtime(n)=Σauto−Σoff`（円）。索引・診断はこの比較では0。固定prefixチェックポイントと、回答履歴が分岐する継続会話を分離する。

| シナリオ | 比較 | 初回 n=1 | 再利用 n=2 | 訂正後 n=3 |
| --- | --- | ---: | ---: | ---: |
| summary-01 | 固定prefix | +0.124039 | -0.261328 | -0.168897 |
| summary-01 | 継続会話 | -0.067367 | -0.105042 | -0.126114 |
| summary-02 | 固定prefix | +0.182627 | -0.163789 | +0.098816 |
| summary-03 | 固定prefix | +0.250952 | -0.120048 | +0.123082 |
| summary-04 | 固定prefix | +0.239777 | -0.130105 | +0.095624 |
| summary-05 | 固定prefix | +0.242810 | -0.121804 | +0.071837 |
| summary-06 | 固定prefix | +0.235307 | -0.120367 | +0.125316 |

固定prefix6シナリオすべてでn=2に初めて累積差≤0となり、訂正後に5/6で再び正へ戻った。継続会話の風鈴1シナリオはn=1から差≤0、3段階でauto2.962251円／off3.088365円。これは異なる履歴へ分岐した1標本であり、恒常的な損益分岐や一般的な節約率を保証しない。

**採用判断：Memory lexical、現行token予算・検索5件・Summaryの保護件数／圧縮条件を維持。Summary autoは既存の適合条件で継続し、費用だけを理由に適用を広げない。** 再利用が多い会話と訂正頻度が高い会話を区別して運用原価を確認する。hybrid、decision、Workerに今回の小標本で品質向上を確認できなかった。定数・version・公開DTOの変更はない。

## 費用台帳と段階別円表示

新campaignの物理192call＝生成126（回答106、Summary16、decision2、Worker2）＋Embedding66（document30、通常query18、診断query18）。通常実行62.463990円、索引0.037691円、診断0.018844円、分類不明0円、合計62.520525円。DBの `app_provider_calls`／`app_generation_receipts`／`search_operations` とorigin＋call/operation IDを照合した。

段階額は新campaign IDで抽出。CLIのraw phaseReportは同じ台帳にある旧campaignの同名phaseを含むため、raw S1／S2額を今回だけの額として表示しない。S4起動時には完了済みS1の表示も再生成されるため、段階終了時の累計は各実行ログ・acceptanceとunitの時刻を照合して本表に示した。

| 段階 | 状態 | 新trial / 物理call | 新段階費用（円） | 共有累計（円） | 旧不明／予約（円） | 利用可能（円） |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| S0 | COMPLETED | 0 / 0 | 0.000000 | 2.051674 | 1件 / 319.276667 | 678.671659 |
| S1 | COMPLETED | 1 / 1 | 0.186937 | 2.238611 | 1件 / 319.276667 | 678.484722 |
| S2 | COMPLETED | 73 / 133 | 45.007215 | 47.245826 | 1件 / 319.276667 | 633.477507 |
| S3 | COMPLETED | 0 / 0 | 0.000000 | 47.245826 | 1件 / 319.276667 | 633.477507 |
| S4 | COMPLETED | 32 / 58 | 17.326373 | 64.572199 | 1件 / 319.276667 | 616.151134 |
| S5 | COMPLETED | 0 / 0 | 0.000000 | 64.572199 | 1件 / 319.276667 | 616.151134 |

全段階の上限は1,000円（`provisional_default`、ユーザー指定額ではない）。S0／S3／S5とD01／C01診断はAPI費用0円。新たな未確定call／保持予約は0。旧campaignの結果不明1件と全額319.276667円を維持し、完了済みや不明attemptを再送していない。**確認できた共有累計64.572199円＋旧未確定予約319.276667円。請求合計の確定額ではない。** Provider残高UNKNOWN、請求実額UNRECONCILED。今回の計画は完了し、live再開は不要。

価格版 `google-standard-gemini-3.8-flash-2026-12-01-ecb20261130-v1`、元通貨USD、為替159.638333027355 JPY/USD（ECB 2026-11-30、JPY/EUR173.91÷USD/EUR1.0894）を固定。税・決済手数料は含まない。[価格snapshot](../test/fixtures/mem3-eval/pricing-gemini-3.8-flash-2026-12-01.json)と `official-preflight.json` に取得・確認日時と出典を記録。実行前に[生成価格](https://aistudio.google.com/docs/models/gemini-3.8-flash)、[Embedding価格](https://aistudio.google.com/docs/models/gemini-embedding-2)、[Thinking](https://aistudio.google.com/docs/thinking?generate-content=true)を照合した。

生成は100万tokens当たり入力$0.75、出力（thoughtsを含む）$3.75、cached入力$0.075。Embeddingは100万tokens当たり$0.20＝1,000tokens当たり200 microUSD。Host計算単位は生成100万／Embedding1,000で検証し、各段階で安全側の予約を永続化してから送信。cached割引は価格記録に存在するが現行Host計算が割引を反映しない差を保持する。2026年12月の期限付き価格で、snapshotの再確認期限2026-12-31T00:00:00Z以後はそのまま新規送信しない。

## 検証と性能の限界

実測HEADで独立検証した。`npm ci`成功（9.959秒、初回は既定cacheの権限で失敗しworkspace内cacheへ変更、lockfile不変）、typecheck成功13.797秒、build成功4.614秒、評価器118件成功54.347秒。テスト・型チェック・buildはキー除去と外部通信遮断、API費用0円。

**`npm test`は2,703 PASS／1 FAIL（2,704件、952.919秒）。** G1-08の80ms deadlineが全体試験の負荷下でmock送信前に切れ、期待する送信1回に対し0回だった。RunはFAILED／DEADLINE_EXCEEDEDで回答なし。単独再実行は1 PASS／0 FAIL。元の失敗ログを残し、全体成功に読み替えず、timeoutやテスト閾値を変更していない。PR #42等の回帰を含む実行ログはarchiveに同梱する。

保存結果のscore／reportはキー除去・外部通信遮断で再生成した。dev時の共有台帳hash不変、最終時も `3bd72115eba5e2c78c4f6c1c17babea7455ad72aee3f9320f5131615b9b73ce1` のまま。旧105ファイル、旧7 unit、旧8 transportが不変。新234 SQLiteのintegrityはok、未checkpointのWALなし、186 Run完了、holdは80 RELEASED／18 CONSUMED、予約残留なし。認証account／sessionは空、既知secret値とAPIキー形式のスキャンは検出0。別領域へ展開したarchiveの106採点結果と分類別reportも通信なしで再計算し、原集計との完全一致を確認した。

機器はLinux6.18.64、Intel Xeon Platinum8573C、logical CPU5、Node24.19.0。並行度1、OS cache未flush。trialごとに数えたSource1630件の文字長はmin16／p50 340／p95 340／max340（ユニーク文書件数ではない）。Summary初回は利用可能なSummaryなし、reuseは適合済みSummaryあり、訂正後は再計画。全106件の検索・Summary・生成を含むE2Eはp50 4.418秒／p95 11.086秒。少数の異なる条件を混ぜた標本分位点で、安定したp95や本番SLAとは説明しない。

既存の[性能測定](benchmarks/map-mem-3c-performance.json)（実装commit54b275e）に10万MessageのDB／Archive測定を保持。今回の106試行とは別の過去のオフライン測定であり、今回再実行したとは記さない。isolated mixed lexical p95=1304.76msで既存1000ms目安を超えた結果も維持。HTTP共存のlexical p95=424.47ms／approx488.36ms。大規模文書を実Embeddingへ送っていない。対象運用機器での性能・移行・Backup／Restore・TLS・長時間運用は [本稼働前一覧](map-data-memory-preproduction-checklist.md) に残す。

## 版と証跡

| 対象 | 版／SHA256 |
| --- | --- |
| 計画 | `73b97dba7e70b925b16db58a542e391c121133f534aaca69ffcf0582340e0dcf` |
| 実装 | `0b3b1e8c9241e8d0a95215eac411214fe6aede691e72f040a01b0d9d51ef3075` |
| dataset／Gold mem3-ja-v1.0.0 | `f1d235f1163aff3a7e642cbcf0de778395328bcc5e26fd122acdb22bd65b3950` |
| split | `6b2ceb60b1f263b68964e9f63448730cb604b11cde983c8d5af018d339424813` |
| rubric mem3-rubric-v1.0.0 | `a930531415e5162e462056699cfdeaf9c71e418adabe5167aa5fc574880e40bc` |
| 価格・為替snapshot | `8084c0e9aeecc7176bfbe8148d91110ab2dd45bf5f688e4ecad5f114d830b1c1` |
| scorer／report | mem3-scorer-v2／mem3-report-v3 |

[機械可読集計](benchmarks/map-mem3-full-evaluation.json)は分類・arm・分母・費用・個別判定を含む。原本trial／answer／receipt／Usage／SourceRef／DB／Vault／annotation／checkpoint、固定前dev結果、旧記録、D01／C01診断、実行・試験ログは [復旧archive](benchmarks/artifacts/mem3-full-20261202-01.tar.gz) に同梱。[archive監査](benchmarks/map-mem3-full-evidence-audit.json)にSHA256、payload manifest、秘密情報検査、復旧検証を記す。元の二つのPR #44 archiveは変更していない。

archiveを別場所へ展開してmanifestを検証する。実行中のworkerがないことを確認し、元の `/workspace/work/mem3c-evaluation/` へ復旧する場合は既存正本を無条件上書きしない。planの絶対パス／hashを手編集せず、古いbackupへの巻戻しや複製台帳を別予算として使わない。今回の全trialは完了済みのため、復旧後も有料run／resumeは不要。旧不明callは請求・Usage資料との照合まで保持し、自動再送・予約解放しない。

外部通信を遮断し、キーを除去して次を実行する。archive内 `offline-tools/block-provider.mjs` は外部fetch／HTTPを拒否するpreload。再集計前後で正本台帳hashが一致することを確認する。

```bash
export MAP_MEM3_PLAN=/workspace/work/mem3c-evaluation/campaigns/mem3-full-20261202-01/plan.json
export MAP_MEM3_BLOCK=/workspace/work/mem3c-evaluation/campaigns/mem3-full-20261202-01/offline-tools/block-provider.mjs
env -u GEMINI_API_KEY -u GOOGLE_API_KEY NODE_OPTIONS="--import=$MAP_MEM3_BLOCK" \
  npm run eval:mem3 -- score --plan "$MAP_MEM3_PLAN"
env -u GEMINI_API_KEY -u GOOGLE_API_KEY NODE_OPTIONS="--import=$MAP_MEM3_BLOCK" \
  npm run eval:mem3 -- report --plan "$MAP_MEM3_PLAN"
```

既存手法とMAP独自設計の区別は [評価方法・参考資料](map-mem-3c.md) を継承。今回もIRの事前Gold、Recall／nDCG、固定入力比較、ALCEの回答／引用分離、LongMemEvalの時間・更新・保留観点、永続checkpointを利用した。60件構成、SourceRef供給経路、3チェックポイント、共有予算はMAP向け設計であり、既存論文の完全再現とは主張しない。
