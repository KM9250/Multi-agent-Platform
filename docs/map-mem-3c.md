# MEM-3C　Memory・Archive・Summaryの品質／費用評価

基準mainは `5725770f711553ca38fd18a98f327b2f767775da`（PR #42マージ）。着手時のorigin/mainと一致した。MEM-3BのSummary／Context契約とPR #42のF-01・F-02を維持し、主な追加先を評価コード、fixture、試験、結果、運用文書とする。日時の表示は日本時間、証跡中の時刻はISO 8601と明示タイムゾーンを使う。

評価器の動作確認と実モデルの品質確認を分ける。`synthetic` の成功から実モデルの正答率・費用削減を主張しない。Provider UsageからHost単価で計算した額は「円換算費用推計」であり、請求資料と照合するまでは請求実額を「未照合」とする。

## 状態と実測の制約

**実Provider評価は利用者の明示指示により保留（`user_paused`）。** 2026年12月1日に「実測は保留し、実装・検証・PRまで完成させる」と指示されたため、今回は有料送信を行わず、実装・オフライン検証・レビュー可能なPRまでを完了範囲とする。live品質、Summary実費比較、初期設定変更の採用判断は未実施として残す。新しい実測開始指示があるまでは再開しない。

2026-12-01 11:10（日本時間）の事前確認では、Cloud実行プロセスから `GEMINI_API_KEY` を参照できた。値は記録していない。Hostの `MAP_MODELS`／`MAP_DEFAULT_MODEL` は未設定だった。既存初期Personaの `gemini-2.5-flash`／Thinking 0を候補として調べたところ、公式資料に2026-12-01から別モデルへの自動転送が告知されていたため、この候補の有料送信前に保留とした。

[公式モデル告知](https://aistudio.google.com/docs/models/gemini-2.5-flash)と[廃止予定](https://aistudio.google.com/docs/deprecations#gemini-2.5-flash-models)による転送先は `gemini-3.5-flash-lite`。Thinking設定も変更されるため、従来モデルとして同じ測定を続ける根拠にならない。代替候補の固定ID `gemini-2.5-flash-lite` は現adapterでThinking 0を扱え、公式告知上は廃止されていない。現在は利用者指示による実測保留であり、代替モデルへの有料送信も行わない。UIの `gemini-flash-lite-latest` aliasと同一の固定版だとは扱わない。

[price-preflight.json](../test/fixtures/mem3-eval/price-preflight.json) はこの観測、[pricing-live.json](../test/fixtures/mem3-eval/pricing-live.json) は代替候補の価格snapshotである。後者の作成だけでは有料実行開始の記録にならない。残高は取得しておらず `UNKNOWN`。具体的な実行状態、実測commit、各段階の費用、試験結果は保存したcampaign reportを原本とする。

## データと事前定義Gold

[fixture](../test/fixtures/mem3-eval/) は架空の日本語プロジェクトを使う。回答に必要な事実を原資料に置き、専門知識や外部検索を必要としない。原資料、質問、関連度、必要事実、禁止断定、応答形式を実行前に固定する。検索結果を正解資料へ追認する処理は行わない。

| 分類 | dev | heldout | 合計 |
| --- | ---: | ---: | ---: |
| 現行の承認済みMemory | 8 | 4 | 12 |
| Archive・原文引用・短名・ID | 8 | 4 | 12 |
| 日付・時刻 | 4 | 2 | 6 |
| 訂正・MemoryとArchive | 4 | 2 | 6 |
| 証拠不足・曖昧さ | 4 | 2 | 6 |
| 長期会話・Summary | 12 | 6 | 18 |
| 合計 | 40 | 20 | 60 |

Summaryは6シナリオの「初回生成・再利用・訂正後」の3チェックポイント。4シナリオをdev、2シナリオをheldoutに固定する。同じ会話・同じ事実の言い換えをsplit間に分散しない。heldoutを設定調整へ使った場合は、その利用履歴と新しい版を残し、未使用の最終評価とは呼ばない。

各Goldの論理IDと版は、投入先の実SourceRef・revision・digestへ解決する。範囲は製品契約と同じUTF-16の半開区間 `[start,end)`。解決失敗は `evaluation_invalid` であり、モデルの誤答にしない。根拠群は群の間がOR、同じ群のSource間がAND。Gold、正解文、採点ラベルはProvider入力へ渡さない。

11月11日と誤指定した事柄が実際には11月9日にある例では、11月11日にも語彙の似た別件を置く。approxは既存の暦日±7日という契約のまま内容と実日付を評価し、strictは指定日を拡張しない。評価用の新しい日付検索仕様は導入しない。

## 実行経路と観測

生成の原本は `GenerationCoordinator.accept → execute → 保存結果／receipt`。権限、AI検索binding、検索費用予約、ContextPlan／Compiler、Summaryの適合性・失効、Provider adapter、Usage、lineageを既存実装に通す。

| 観測段階 | 保存して区別するもの |
| --- | --- |
| 対象選択 | 既存context mode／target、Persona、actor、Room、基準時点、検索条件 |
| 実回答側検索 | 通常のMemory／Archive各limit 5、packing前の順位、検証済みSource、methods、coverage |
| 診断検索 | 同条件のAI検索limit 10、nDCG用。原文revision・seq上限・認可・Run binding・予約を維持 |
| 実際の入力 | 通常履歴の原文、検索Contextの原文範囲、派生Summaryを分離 |
| 回答／引用 | 保存済み回答、alias、SourceRef、版、digest、範囲と供給経路 |
| Summary | 新規、再利用、不採用、未生成、失効・再計画、producer receipt、対象Source |
| 費用／時間 | 台帳Usage、Host計算額、保持予約、用途、物理call／operation ID、開始・終了 |

limit 10の診断結果を回答Contextに追加しない。Human検索でAI診断を代用しない。診断のquery embeddingと文書索引構築は通常回答原価と分けて表示し、評価全体の費用には含める。実際の `methods` がlexicalのみなら、設定名がhybridでもDenseの改善とは評価しない。

必要事実の供給は「検索に出現」「検索原文として供給」「通常履歴として供給」「Summary経由」「未供給」を分ける。通常履歴との重複除外だけでは欠落にしない。Summaryの祖先SourceRefだけで原文供給済みにしない。原文引用を要求するGoldでは実際の文字範囲を確認する。

## 採点

MemoryとArchiveを別々に集計する。Recall@5はgrade 2の一意Sourceを分母とし、観測された上位5枠内にある割合。nDCG@10は診断の上位10枠を用い、gainは `2^grade - 1`、discountは `log2(rank + 1)`。同じSourceの2回目以降は得点0であり、重複を消して11位以下を繰り上げない。識別はSourceRef・revision・digestで行い、aliasをIDとして使わない。

関連度未判定を0へ変換しない。正解SourceなしのRecall、理想利得0のnDCGはN/A。証拠不足ケースは確認質問／回答保留の適切さで別に評価する。

構造判定（SourceRef、版、digest、alias、引用範囲、供給の対応）と意味判定を分ける。事実ごとの意味状態は `SUPPORTED`／`CONTRADICTED`／`OMITTED`／`REVIEW_REQUIRED`。数字、単位、否定、例外、日付、発言者、提案と確定の区別、根拠による主張支持を照合する。単語一致だけでSUPPORTEDにしない。

annotationは回答hash、dataset版、scorer版に束縛し、回答箇所・Gold原文根拠・判定理由を残す。Codexが照合した判定は `agent_review` と記録し、人手確認済みとは書かない。判定不能はREVIEW_REQUIREDのまま集計する。再採点とレポート再生成は保存済み出力を使い、有料APIを呼ばない。

Summaryの意味判定対象は実際に圧縮されたSourceの必要事実。保護履歴・pinの原文だけで正解できる事実をSummary成功として数えない。JSON形式が有効なことと、内容が正しいことも分ける。

各分類に予定・完了・失敗・未実施・採点済み・意味未確定の件数と分母を表示する。失敗は `routing`／`retrieval`／`packing`／`summary`／`answer`／`citation`／`source_unavailable`／`evaluation_invalid`、Provider障害、予算停止を区別する。

## 比較条件

liveの前に保存したrun matrixでケース・arm・反復数を固定する。基準は60件、Memory lexical／hybridは該当ケース、Summary off／autoは18チェックポイント、decision／Workerはdevの代表ケースだけ。基本1試行。追加反復には揺れや具体的な障害の調査理由を記録する。

Summaryの主比較は単一の明示Persona、Workerなし、独立DB／Vault。原文prefix、revision、seq、基準時刻、質問、モデル、Thinking、入出力上限、検索条件を一致させる。ProviderRequestにないseed／temperatureを固定したとは説明しない。設定・入力digestを保存する。

固定入力比較と、生成した回答が次回履歴へ入る継続運用比較は別に報告する。共通prewarm snapshotを使う場合は整合した停止状態／Backupを使い、producer receipt、lineage、対象Source、設定digest、snapshot IDを保存する。共通prewarmの費用をcloneごとに再計上しない。

Summary費用は新規・再利用・訂正後の再生成を含めて `ΔC(n)=C_auto(1..n)-C_off(1..n)` を計算する。未確定Usageがあれば損益分岐は未確定。off側の容量超過、必要なPersonaのIGNORE、欠落した回答を正常な節約例にしない。

## 費用と停止・再開

未設定時の総額上限は今回のCLI暫定値1,000円であり、利用者が指定した金額とは記録しない。既存の低い明示上限、Run、検索profile、段階上限があれば厳しい方を守る。独立DB、出力root、trial、campaignの再作成、再開によって今回の総額をリセットしない。

単一worker lockと永続checkpointで、送信前に `確認済み費用＋未確定保持予約＋次の保守的予約 <= 総額上限` を確認する。予約の永続化成功後にだけ送信する。decision、Summary（不採用を含む）、Worker、回答、query／document embedding、診断、追加judgeが対象。費用の原本は `app_provider_calls`／`app_generation_receipts`／`search_operations`。originと物理IDで重複を除き、再利用SummaryのproducerUsageやsnapshotの古いreceiptを重複計上しない。

生成単価は100万tokens単位、検索Embeddingは1,000tokens単位。生成のoutputにthoughtsを加えて現行Host式で切り上げる。cached割引は現行Host式に未反映なので請求差として残す。税・決済手数料は今回snapshotに含めない。不完全Usage、null費用、結果不明を0へ補完しない。

料金は [Google公式料金表](https://aistudio.google.com/docs/pricing) のStandard・非Batch・textを参照する。候補の固定2.5 Flash-Liteは入力USD0.10／出力USD0.40 per million tokens、Embedding 2 textはUSD0.20 per million tokens（Host設定200 microUSD per thousand）。為替は [ECB](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html) の2026-11-30同日値から `173.91 / 1.0894` JPY/USD。campaignでは安全側へ12桁の `159.638333027355` を固定し、内部はmicro-JPY、表示は円換算推計とする。ECBの日付は営業日単位の参考値であり、決済レートではない。価格の`effectiveAt`はsnapshot採用時刻で、公式が示していない料金開始時刻を捏造したものではない。

transport observerはfetch注入点で送信・応答日時と固定分類のHTTP status／reasonのみを保存し、元Responseをadapterへ返す。本文全体・header・キー・課金アカウント識別を保存しない。[公式課金説明](https://aistudio.google.com/docs/billing#prepay)の402と、429のrate／quota、401／403の認証／アクセス拒否を区別する。現在の[API errors](https://aistudio.google.com/docs/api-errors)文書はInteractions APIを説明しているため、製品のv1beta generateContent／embedContentへそのJSON形を流用しない。

制限や支払拒否は応答観測時点で停止を立て、Embedding失敗後のlexical fallbackから回答へ進む場合も次の送信を止める。timeout・接続切断・DISPATCH_INTENTは結果不明のまま保持し、自動再送しない。元adapterのOUTCOME_UNKNOWNを確定0費用へ書き換えない。PARTIAL Usageでも保持予約が十分なら残予算の範囲で進められるが、同じ不明送信は再送しない。

再開は同じ評価ID／checkpointを指定する。完了trialは保存結果を使用し、未送信が確認できた残件だけ進める。明示的な追加試行には元attemptとの対応と追加費用を記録する。予算増額、自動チャージ、別キー／別アカウント切替え、残高回復を推測した自動再開は行わない。

各段階の完了／停止時に、段階費用、累計、未確定件数・保持予約、総額上限、次の利用可能予算、価格版、通貨、為替と基準日時、請求照合状態、停止理由、再開条件をCLIと保存reportへ出す。外部APIを呼んでいない段階だけAPI費用0円とする。

## 操作と証跡

```bash
npm run test:mem3-eval
npm run eval:mem3 -- plan --mode synthetic --output ../work/mem3c-evaluation/synthetic
npm run eval:mem3 -- run --plan ../work/mem3c-evaluation/synthetic/plan.json --mode synthetic --through S4
npm run eval:mem3 -- score --plan ../work/mem3c-evaluation/synthetic/plan.json
npm run eval:mem3 -- report --plan ../work/mem3c-evaluation/synthetic/plan.json
```

次のlive例は後日の再開手順であり、現在の利用者指示では実行しない。新しい実測開始指示を受け、モデル選択・最新価格・予算を保存済み計画で固定してから実行する。既定予算はCLI暫定値1,000円。`--budget-jpy` を省略しても「利用者指定額」とは記録しない。

```bash
npm run eval:mem3 -- plan --mode live --output ../work/mem3c-evaluation/live --prices test/fixtures/mem3-eval/pricing-live.json --model gemini-2.5-flash-lite
npm run eval:mem3 -- run --plan ../work/mem3c-evaluation/live/plan.json --mode live --through S1
npm run eval:mem3 -- run --plan ../work/mem3c-evaluation/live/plan.json --mode live --through S2
npm run eval:mem3 -- run --plan ../work/mem3c-evaluation/live/plan.json --mode live --through S4
npm run eval:mem3 -- score --plan ../work/mem3c-evaluation/live/plan.json --annotations ../work/mem3c-evaluation/live/annotations
npm run eval:mem3 -- report --plan ../work/mem3c-evaluation/live/plan.json
```

停止原因を解消して同じ計画を続ける場合は `resume --plan ../work/mem3c-evaluation/live/plan.json --mode live --through S4 --ack <保存された停止理由>`。ackは不明送信の再送や保持予約の解放を許可するものではない。`DISPATCH_INTENT`／OUTCOME_UNKNOWNに該当するattemptは保全し、未送信が確認できた残件だけ進む。

`plan` はデータ・設定・比較・価格・予算を検証して予定を保存する。`run` は保存済み計画を明示したsyntheticまたはliveで実行する。`resume` は同じcheckpointを続行する。`score` は実出力とannotationから採点する。`report` は保存証跡を再集計する。plan／score／reportと通常のnpm testは外部APIを呼ばない。既存の単発 `test:app-data-provider` の最大1呼び出し契約は変更しない。

Gitには小さいfixture・Gold・split・設定例・採点規則・価格snapshot・集計JSON・文書を含める。専用評価出力先には生回答、実入力観測、resolved Gold、annotation、trial DB／Vault、receipt、Usage、transport固定分類、checkpoint、lockを保持する。通常運用のDB／Vault／Obsidianを使用しない。入力・設定・dataset・split・scorer・実測コードcommitのhashから追跡できるようにする。文書や表示だけの変更で有料送信を繰り返さない。

## 検証・性能・採用判断

最終確認は `npm run typecheck`、`npm run build`、`npm test`、`npm run test:mem3-eval` と既存の必要な統合試験。評価器試験は良い結果と悪い結果を用い、重複・誤版・関連度未判定・正解なし・範囲欠落・数値／否定の誤答・不完全Usage・二重計上・送信前予算不足・402／429／認証拒否・再開時の再送禁止を区別する。実残高を消耗させる障害試験は行わない。

今回のローカル性能証跡は [性能集計JSON](benchmarks/map-mem-3c-performance.json)、既存統合試験は [統合試験JSON](benchmarks/map-mem-3c-integrations.json) に保存する。これらのAPI費用は0円。性能は既存のDB／Archive／Summaryベンチマークを使い、機器、件数と文書長分布、cold／warm、並行度、測定数、p50／p95、End-to-Endを記録する。少数API呼び出しのp95を安定した本番遅延と説明しない。10万Message規模のローカル試験を全件実Embedding送信へ拡張しない。

実Providerの比較が完了するまでは、lexical／hybridの優劣、Summaryの費用削減、token予算・圧縮閾値の変更を判断しない。現行の検索各5件・Context予算・圧縮条件は維持する。完了後も品質、分母、未測定、費用未確定を併記し、改善を確認できない設定は現行維持または判断保留とする。

本稼働直前の既存確認事項は [確認一覧](map-data-memory-preproduction-checklist.md) に集約する。実Provider評価の成功を、実データ移行、対象機器のBackup／Restore、TLS、長時間運用の成功へ置き換えない。

## 既存手法とMAP固有の設計判断

| 既存手法・資料 | 今回取り入れる部分 |
| --- | --- |
| [IRのtest collection](https://nlp.stanford.edu/IR-book/html/htmledition/information-retrieval-system-evaluation-1.html) | 文書・情報要求・関連度を実行前に固定し、検索結果からGoldを作らない |
| [Recall／nDCG](https://nlp.stanford.edu/IR-book/html/htmledition/evaluation-of-ranked-retrieval-results-1.html) | 正解Source取得率と段階的関連度による順位を分けて評価 |
| 固定入力の比較実験 | 同じ原文・質問・設定から独立環境でoff／autoを比較 |
| [ALCE](https://aclanthology.org/2023.emnlp-main.398/) | 回答内容の正しさと引用が主張を支持するかを分ける |
| [LongMemEval](https://arxiv.org/abs/2410.10813) | 時間、知識更新、複数会話、回答保留の評価観点 |
| 永続checkpointと再送抑制 | 中断後の完了済み／結果不明の有料処理を自動再送しない |

日本語60件の構成、SourceRefと実際のContext供給経路を結ぶ観測、Summaryの3チェックポイント、既存台帳と評価全体予算を組み合わせた実行制御はMAP向けの設計判断である。上記ベンチマークの導入や論文手法の完全再現とは説明しない。
