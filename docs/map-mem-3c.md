# MEM-3C　Memory・Archive・Summaryの品質／費用評価

基準mainは `5725770f711553ca38fd18a98f327b2f767775da`（PR #42マージ）。着手時のorigin/mainと一致した。MEM-3BのSummary／Context契約とPR #42のF-01・F-02を維持し、主な追加先を評価コード、fixture、試験、結果、運用文書とする。日時の表示は日本時間、証跡中の時刻はISO 8601と明示タイムゾーンを使う。

評価器の動作確認と実モデルの品質確認を分ける。`synthetic` の成功から実モデルの正答率・費用削減を主張しない。Provider UsageからHost単価で計算した額は「円換算費用推計」であり、請求資料と照合するまでは請求実額を「未照合」とする。

## 状態と実測の制約

**最新状況（2026年12月2日）：** PR #44マージ `87e16f3` を固定し、元の106試行（dev74／heldout32）の実Provider評価・採点を完了した。回答103 PASS／3 FAIL、未判定0。新本線の費用推計62.520525円、旧分を含む共有累計64.572199円、旧結果不明1件の予約319.276667円を維持する。製品・Gold・設定は変更していない。[本比較の品質・費用・検証・復旧証跡](map-mem3-full-evaluation.md)、[D01／C01独立診断](map-mem3-d01-c01-diagnostics.md)、[本稼働前一覧](map-data-memory-preproduction-checklist.md)を参照。以下は過去の工程時点の記録であり、現在の未実施範囲とは区別する。

**PR #43マージ後の履歴：** Gemini 3.8 FlashとGemini 4の4モデルへの対応、モデル別Thinking・料金・応答版の記録、共有台帳の価格追加、小規模dev計画を実装した。設定・検証・実測手順は [モデル対応](map-gemini-model-support.md) を参照。その作業環境にはAPIキーと元の共有live台帳がなく、当時の実Provider実測は未開始だった。以下の未実装項目はPR #43監査時点の記録として残す。

### PR #43マージ時点の記録

**現在の実測未開始理由は、対象モデルへの対応・設定確認が未完了であること。** 追加修正指示書v1.1第2節の最新方針に従い、実測対象1モデルの明示ID、Thinking、許可設定、Usage・費用計算、要求モデルと応答modelVersion等の記録、価格snapshot、送信上限が整い、通常の事前確認が通れば、追加のユーザー承認待ちを設けず、既存予算内の代表devケースから小規模実測へ進む。Gemini 4ファミリー全機種の対応完了は、最初の実測開始条件にしない。

初回実装とF-01～F-04修正時点では、利用者の「実測は保留し、実装・検証・PRまで完成させる」という指示により `user_paused` であった。その時点の実API呼出し0件・実費0円・段階別状態は履歴として保持する。最新方針は追加承認待ちを解除するものであり、過去の台帳や停止理由を書き換えるものではない。live品質、Summary実費比較、初期設定変更の採用判断はまだ未実施。

現在の追加修正は、再監査HEAD `2d743a4a12b188c86bdfbe38c940e7b21c500804` に対するF-01-R1（report入口の採点版検証）とF-04-R1（診断結果不明の集計）を同じPR #43で扱う。前回F-01～F-04、標準60ケース、40／20 split、有限matrix 106試行、保存済み回答・Source・Usage・台帳を維持し、保存データとmock transportで検証する。モデル対応は合意済みの別PRで扱う。

2026-12-01 11:10（日本時間）の事前確認では、Cloud実行プロセスから `GEMINI_API_KEY` を参照できた。値は記録していない。Hostの `MAP_MODELS`／`MAP_DEFAULT_MODEL` は未設定だった。既存初期Personaの `gemini-2.5-flash`／Thinking 0を候補として調べたところ、公式資料に2026-12-01から別モデルへの自動転送が告知されていたため、この候補の有料送信前に保留とした。

[公式モデル告知](https://aistudio.google.com/docs/models/gemini-2.5-flash)と[廃止予定](https://aistudio.google.com/docs/deprecations#gemini-2.5-flash-models)による転送先は `gemini-3.5-flash-lite`。Thinking設定も変更されるため、従来モデルとして同じ測定を続ける根拠にならない。代替候補の固定ID `gemini-2.5-flash-lite` は当時のadapterでThinking 0を扱え、確認した公式告知上は廃止されていなかった。当時は利用者指示により代替モデルへの有料送信も保留した。UIの `gemini-flash-lite-latest` aliasと同一の固定版だとは扱わない。

[price-preflight.json](../test/fixtures/mem3-eval/price-preflight.json) はこの観測、[pricing-live.json](../test/fixtures/mem3-eval/pricing-live.json) は代替候補の価格snapshotである。後者の作成だけでは有料実行開始の記録にならない。snapshot内の当時の許可状態は履歴として保持し、現在の追加承認Gateへ転用しない。残高は取得しておらず `UNKNOWN`。具体的な実行状態、実測commit、各段階の費用、試験結果は保存したcampaign reportを原本とする。

再監査HEADのコード確認では、モデル名をallowlistへ追加できるだけでは、予定モデルの対応完了にならない。具体的な未完了条件は以下のとおり。

| 対象 | 確認した実装と不足 |
| --- | --- |
| 明示IDと能力 | [types.ts](../types.ts) の既存定義はGemini 3.1 Pro Preview／3 Flash Preview等で、予定するGemini 3.8 Flash／Gemini 4の追加対応は含まれない。[GeminiProvider](../server/generation/provider.ts) の `supports` はallowlistへの所属判定であり、モデル別能力の保証ではない |
| Thinkingと評価条件 | `ProviderRequest` は数値 `thinkingBudget` のみ。adapterはGemini 3の明示した数値budgetを拒否し、送信payloadへ数値Thinkingを載せる対象は2.5系だけ。[評価plan](../test/eval/mem3/plan.ts) は `thinkingBudget: 0` を固定し、[CLI](../test/eval/mem3/cli.ts) もadapter検証を行う。新モデルの能力・既定値への対応と検証が必要 |
| 応答モデルとUsage | 既存 `ProviderResult` はtext・finish・usageを返し、要求modelと応答modelVersionを対で保存する経路がない。対象モデルのUsage意味、費用単位、Thinking扱いと併せて別PRで対応する |
| 価格・送信条件 | 保存live価格候補は旧2.5 Flash-Lite用。新対象1モデルの公式情報で価格snapshot、許可設定、入出力上限と保守的予約を確認する。旧候補価格を流用せず、共有累積予算の上限1,000円またはより低い明示上限を維持する |

これらはモデル対応の技術条件であり、新しい承認Gateや停止理由enumは追加しない。現在の2件の修正に、モデル実装、価格変更、有料送信は含めない。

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

custom datasetを選択した場合も、送信前照合、入力受理後の `@input` を含む解決、保存出力の再採点を、選択済みscenarioと保存した `plan.dataset` に束縛する。標準fixtureを暗黙に読み直して代用しない。元のcustomファイルがなくても保存planとartifactから再採点でき、本文・版・digest・dataset hash・scenario対応の不一致は引き続き拒否する。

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

引用annotationでは、回答の抜粋に加え、当該aliasが指す実供給原文の確認抜粋を残す。抜粋の位置はSource本文上のUTF-16半開区間であり、供給文字列内の相対位置ではない。aliasを保存trialから一意に解決し、SourceRef・版・digestと供給範囲を検証したうえで、抜粋が実供給範囲内にあり保存原文と一致することを確認する。確認抜粋のない `SUPPORTED` は採点証拠の不整合とし、引用PASSへ進めない。未判定テンプレートの空欄は正常なREVIEW_REQUIREDとして扱う。

引用の `factId` は、そのaliasが当該factの証拠groupの一部を担うという意味を持つ。対応Goldと実供給原文・範囲の双方を満たす根拠を少なくとも1件必要とし、説明用の追加Goldは許容する。factIdなしの補足引用も記録できるが、必須factの意味上の充足を自動で加算しない。`A AND B`は別aliasで分担でき、`(A AND B) OR (C AND D)`へAとDだけを混ぜて充足させない。抜粋一致は確認記録の整合性であり、主張を意味上支持するかは引き続きレビュー判定する。annotationの不整合だけでモデル回答の意味FAILを確定しない。

Summaryの意味判定対象は実際に圧縮されたSourceの必要事実。保護履歴・pinの原文だけで正解できる事実をSummary成功として数えない。JSON形式が有効なことと、内容が正しいことも分ける。

各分類に予定・完了・失敗・未実施・採点済み・意味未確定の件数と分母を表示する。失敗は `routing`／`retrieval`／`packing`／`summary`／`answer`／`citation`／`source_unavailable`／`evaluation_invalid`、Provider障害、予算停止を区別する。

## 比較条件

liveの前に保存したrun matrixでケース・arm・反復数を固定する。基準は60件、Memory lexical／hybridは該当ケース、Summary off／autoは18チェックポイント、decision／Workerはdevの代表ケースだけ。基本1試行。追加反復には揺れや具体的な障害の調査理由を記録する。

Summaryの主比較は単一の明示Persona、Workerなし、独立DB／Vault。原文prefix、revision、seq、基準時刻、質問、モデル、Thinking、入出力上限、検索条件を一致させる。ProviderRequestにないseed／temperatureを固定したとは説明しない。設定・入力digestを保存する。

固定入力比較と、生成した回答が次回履歴へ入る継続運用比較は別に報告する。共通prewarm snapshotを使う場合は整合した停止状態／Backupを使い、producer receipt、lineage、対象Source、設定digest、snapshot IDを保存する。共通prewarmの費用をcloneごとに再計上しない。

Summaryの通常実行費用は新規・再利用・訂正後の再生成・不採用の生成も含め、`ΔC_runtime(n)=Σ通常実行費用(auto)-Σ通常実行費用(off)` を計算する。索引作成と診断の費用はこの差から分け、campaign総額には含める。通常実行費用が同じで診断費用だけが違う場合、通常実行の累積差は変えない。未確定Usage、分類不明、失敗したarm、未実施、syntheticの比較から実モデルの損益分岐を確定しない。off側の容量超過、必要なPersonaのIGNORE、欠落した回答を正常な節約例にしない。

## 費用と停止・再開

未設定時の総額上限は今回のCLI暫定値1,000円であり、利用者が指定した金額とは記録しない。既存の低い明示上限、Run、検索profile、段階上限があれば厳しい方を守る。独立DB、出力root、trial、campaignの再作成、再開によって今回の総額をリセットしない。

単一worker lockと永続checkpointで、送信前に `確認済み費用＋未確定保持予約＋次の保守的予約 <= 総額上限` を確認する。予約の永続化成功後にだけ送信する。decision、Summary（不採用を含む）、Worker、回答、query／document embedding、診断、追加judgeが対象。費用の原本は `app_provider_calls`／`app_generation_receipts`／`search_operations`。originと物理IDで重複を除き、再利用SummaryのproducerUsageやsnapshotの古いreceiptを重複計上しない。

レポートは元の物理呼出し記録から「診断」「索引作成」「通常実行」「分類不明」のいずれか1区分へ集計する。診断フラグを最優先し、それ以外のDOCUMENT_EMBEDDINGを索引作成、確認できる通常生成と通常query embeddingを通常実行とする。未知用途を便宜上通常実行へ入れない。trialごと、category・split・arm・phase・mode別、全体に区分を残し、分類不明を含めた確認額の和が確認済み総額と一致することを検証する。

金額が不明なことと分類だけが不明なことは区別する。既知の部分額、Usage／結果不明、保持予約を残し、trial全体の予約で用途へ割り当てられない分は「未配分の保持予約」とする。古いartifactに内訳の根拠がなければ既知の総額を保ち、内訳を不明と表示する。reportは台帳・停止状態・保持予約を書き換えない。回帰試験の模擬17円（通常5円・索引7円・診断5円）は実費ではなく、追加実費0円へ合算しない。

生成単価は100万tokens単位、検索Embeddingは1,000tokens単位。生成のoutputにthoughtsを加えて現行Host式で切り上げる。cached割引は現行Host式に未反映なので請求差として残す。税・決済手数料は今回snapshotに含めない。不完全Usage、null費用、結果不明を0へ補完しない。

料金は [Google公式料金表](https://aistudio.google.com/docs/pricing) のStandard・非Batch・textを参照する。候補の固定2.5 Flash-Liteは入力USD0.10／出力USD0.40 per million tokens、Embedding 2 textはUSD0.20 per million tokens（Host設定200 microUSD per thousand）。為替は [ECB](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html) の2026-11-30同日値から `173.91 / 1.0894` JPY/USD。campaignでは安全側へ12桁の `159.638333027355` を固定し、内部はmicro-JPY、表示は円換算推計とする。ECBの日付は営業日単位の参考値であり、決済レートではない。価格の`effectiveAt`はsnapshot採用時刻で、公式が示していない料金開始時刻を捏造したものではない。

transport observerはfetch注入点で送信・応答日時と固定分類のHTTP status／reasonのみを保存し、元Responseをadapterへ返す。本文全体・header・キー・課金アカウント識別を保存しない。[公式課金説明](https://aistudio.google.com/docs/billing#prepay)の402と、429のrate／quota、401／403の認証／アクセス拒否を区別する。現在の[API errors](https://aistudio.google.com/docs/api-errors)文書はInteractions APIを説明しているため、製品のv1beta generateContent／embedContentへそのJSON形を流用しない。

制限や支払拒否は応答観測時点で停止を立て、Embedding失敗後のlexical fallbackから回答へ進む場合も次の送信を止める。timeout・接続切断・DISPATCH_INTENTは結果不明のまま保持し、自動再送しない。元adapterのOUTCOME_UNKNOWNを確定0費用へ書き換えない。PARTIAL Usageでも保持予約が十分なら残予算の範囲で進められるが、同じ不明送信は再送しない。

再開は同じ評価ID／checkpointを指定する。完了trialは保存結果を使用し、未送信が確認できた残件だけ進める。明示的な追加試行には元attemptとの対応と追加費用を記録する。予算増額、自動チャージ、別キー／別アカウント切替え、残高回復を推測した自動再開は行わない。

送信前の予算不足は対象trialだけに `BUDGET_PAUSED`／`EVALUATION_BUDGET` とtrial・unit・attempt識別を保存し、予約未作成と作成済みを分ける。予約時の保存失敗や整合性例外を予算不足へ変換しない。明示resumeとackの際、対象trialが未送信でtransport intent等がないことを確認して残予算で予約を再取得する。不足が続けば同じtrialで停止し、後続へ進まない。既存のSTARTING救済条件、完了済み・送信済み・結果不明の再送抑止、未確定予約の保持を維持する。

CoordinatorのerrorCodeと、trialに束縛されたProvider停止理由・評価停止理由は別に保存する。429の `RATE_OR_QUOTA_LIMIT` と実行結果の `SEARCH_OUTCOME_UNKNOWN` は同時に成立し、集計のproviderErrorとoutcomeUnknownも重複し得る。全体停止を解除しても過去trialの原因を消さず、別trialへ転記しない。旧証跡から原因を復元できない場合は不明とし、停止分類を予定件数に一致する排他的内訳とは扱わない。

各段階の完了／停止時に、段階費用、累計、未確定件数・保持予約、総額上限、次の利用可能予算、価格版、通貨、為替と基準日時、請求照合状態、停止理由、再開条件をCLIと保存reportへ出す。外部APIを呼んでいない段階だけAPI費用0円とする。

## 操作と証跡

新しいsynthetic計画を作る場合の例。既存計画を上書きしない未使用の出力先を指定する。保存済み106試行の再採点は、後述の既存 `synthetic/plan.json` に対する `score`／`report` のみを使う。

```bash
npm run test:mem3-eval
npm run eval:mem3 -- plan --mode synthetic --output ../work/mem3c-evaluation/synthetic-new
npm run eval:mem3 -- run --plan ../work/mem3c-evaluation/synthetic-new/plan.json --mode synthetic --through S4
npm run eval:mem3 -- score --plan ../work/mem3c-evaluation/synthetic-new/plan.json
npm run eval:mem3 -- report --plan ../work/mem3c-evaluation/synthetic-new/plan.json
```

次のlive例は、PR #43の追加修正・再監査と、別PRで対象1モデルの対応・設定確認が済んだ後の手順である。通常の事前確認が通れば追加の再開承認を求めず、既存予算内で代表devケースから開始する。`MEM3_MODEL`と`MEM3_PRICE_SNAPSHOT`は、その時点で確認したモデルIDと価格snapshotを指定する。既定予算はCLI暫定値1,000円。`--budget-jpy` を省略しても「利用者指定額」とは記録しない。

```bash
npm run eval:mem3 -- plan --mode live --output ../work/mem3c-evaluation/live --prices "$MEM3_PRICE_SNAPSHOT" --model "$MEM3_MODEL"
npm run eval:mem3 -- run --plan ../work/mem3c-evaluation/live/plan.json --mode live --through S1
npm run eval:mem3 -- score --plan ../work/mem3c-evaluation/live/plan.json --annotations ../work/mem3c-evaluation/live/annotations
npm run eval:mem3 -- report --plan ../work/mem3c-evaluation/live/plan.json
```

後続dev比較は保存matrixのS2、設定を固定した最終評価はS4であり、heldoutを設定探索に使わない。未採用の旧価格候補ファイルを、新モデルの料金確認済み設定としてそのまま使わない。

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

## 初回実装の記録（監査対象4d46614）

以下は修正前の実装と保存済み106試行について、2026年12月1日に作成した記録である。70件の評価器試験、2,614件の全体回帰、当時のartifact点検はその時点の確認範囲を示す。後続のPR #43監査でF-01～F-04が再現したため、これらの数字を修正後HEADの検証結果や4項目の不存在の証明として扱わない。

評価器実装・オフライン検証は完了。実Provider評価は **利用者指示による保留**。実Provider呼出し0件、実モデル回答0件、実回答の意味判定0件である。以下の合成実行件数を、live品質確認の分母へ混ぜない。

実行コードcommitは `bbc96f02855b5286f480c63a180ed42a136a8299`、実行対象hashは `4649b727da39f2bdea0add0b1a2303f85c8e14e3b6695776a14a7f0fd0386aeb`。製品側差分はpacking前の不変な検索結果観測hookと、既存Embedding adapterの内部注入点に限定した。公開DTO・UI・製品DB schema・検索件数・Summary contract versionは変更していない。PR #42のF-01／F-02を含む回帰を維持した。

| 確認 | 結果 | 証跡 |
|---|---|---|
| `npm run typecheck` | 成功 | `work/mem3c/typecheck-final.log` |
| `npm run build` | 成功、3.19秒 | `work/mem3c/build-final.log` |
| `npm test` | 2,614成功、失敗・skip・cancel 0、663.00秒 | `work/mem3c/npm-test.log` |
| `npm run test:mem3-eval` | 70成功、失敗・skip・cancel 0、22.15秒 | `work/mem3c/mem3-eval-final.log` |
| Browser統合 | context／summary／search／memory／app-dataの5入口成功 | [統合証跡](benchmarks/map-mem-3c-integrations.json) |
| 既存MACP統合 | MACP 9、notification 8成功 | 同上。既定の上流固定commit `e88937d` |
| CLI全行程 | plan→run/resume→score→report、106/106試行完了 | [オフライン集計](benchmarks/map-mem-3c-offline.json) |
| 保存証跡の独立点検 | 106試行、問題0件 | [artifact監査](benchmarks/map-mem-3c-artifact-audit.json) |

全体試験の起動後に追加されたdataset／plan／観測／transport経路の試験も、最終専用70件で実施した。両スイートの件数は重複するため合計しない。HTTP 402／429／401およびHTTP 200の壊れたEmbedding応答は、mock transportを使って実Coordinator経由でも確認し、lexical fallback後の新規生成・診断送信を0件に抑えた。テストのための実API呼出しは0件。

最初のCLI実行は、評価Vaultをリポジトリ配下へ置こうとして既存保護により送信前停止した。これを評価器の不備として保存し、`plan`に同じ配置の事前拒否を追加した。製品保護を緩めず、専用出力先をリポジトリ外へ修正して再実行した。旧証跡 `work/mem3c/synthetic/` と共通予算台帳は保持し、総額をリセットしていない。実行が終わったDBはcheckpoint・close済みである。

### 固定版と再監査

| 対象 | 版／内容hash |
|---|---|
| Dataset | `mem3-ja-v1.0.0` / `f1d235f1163aff3a7e642cbcf0de778395328bcc5e26fd122acdb22bd65b3950` |
| Split | `6b2ceb60b1f263b68964e9f63448730cb604b11cde983c8d5af018d339424813` |
| Rubric | `mem3-rubric-v1.0.0` / `a930531415e5162e462056699cfdeaf9c71e418adabe5167aa5fc574880e40bc` |
| Scorer | `mem3-scorer-v1` |
| Plan | `b007e7b2f1eb04095938403f156141e5a9331e0443b00a4bc26c4b3af99039b7` |
| 合成費用表・為替 | `synthetic-zero-api-cost-v1`、JPY、換算率1 |
| 未採用のlive料金候補 | `google-standard-gemini25-flash-lite-2026-12-01-ecb20261130-v1`、USD、ECB 2026-11-30、159.638333027355 JPY/USD |

合成モデルは`synthetic`、Thinking 0、生成入力上限16,384／出力上限2,048、検索は対象ごと5件を維持。実モデルは使用していない。候補価格の確認はモデル採用・実測開始の承認ではない。

生証跡は `/workspace/work/mem3c-evaluation/synthetic/`（このcheckoutから `../work/mem3c-evaluation/synthetic/`）へ保存した。`plan.json`、`checkpoint.json`、`cost-checkpoint.json`、`trials/`、`environments/`、`scores.json`、`report.json`／`report.md`、未判定annotationテンプレート、ファイルごとのSHA256を持つ`evidence-index.json`を含む。全体予算は `work/mem3c-global-ledger/synthetic/evaluation.json`。別のcampaign出力でもこの台帳を使う。liveは別の明示modeでのみ開始され、今回その台帳も有料trialも作成していない。

Gitには [小集計](benchmarks/map-mem-3c-offline.json)、[試行別hash・指標](benchmarks/map-mem-3c-trials.json)、[独立監査](benchmarks/map-mem-3c-artifact-audit.json)、性能・統合証跡を保存した。大きいDB／原入力・回答は専用出力先に残す。下記は保存済み出力だけを使い、外部呼出し0件で再集計する。

```bash
npm run eval:mem3 -- score --plan ../work/mem3c-evaluation/synthetic/plan.json
npm run eval:mem3 -- report --plan ../work/mem3c-evaluation/synthetic/plan.json
```

### 分類別結果と分母

基準60、Memory hybrid追加18、Summary off追加18、dev decision2＋Worker2、継続会話のdev1シナリオ×3点×2armの6試行、合計106を事前固定した。継続6試行の目的は、回答履歴が分岐するときの累積費用を固定prefix比較と分けて記録すること。反復回数は各条件1回であり、総当たりは行わない。

以下は **合成回答を使った既存lexical検索の観測**。回答・引用の実モデル品質ではない。各行は基準armのみで、分類別に実行失敗0、未実施0、構造採点済みは予定件数と同数、意味判定未確定も予定件数と同数。

| 分類 | 予定／完了／構造採点 | 意味未確定 | Memory Recall@5 | Archive Recall@5 | Archive nDCG@10（有効件数） |
|---|---:|---:|---|---|---|
| Memory | 12 / 12 / 12 | 12 | 12/12 | 対象外 | 対象外 |
| Archive | 12 / 12 / 12 | 12 | 対象外 | 12/12 | 0.5869（12） |
| 日付・時刻 | 6 / 6 / 6 | 6 | 対象外 | 4/4、N/A 2件 | 1.0000（4）、N/A 2件 |
| 訂正・関係 | 6 / 6 / 6 | 6 | 6/6 | 1/6 | 0.2094（6） |
| 証拠不足 | 6 / 6 / 6 | 6 | N/A 6件 | N/A 6件 | 0.5258（6、補助grade 1のみ） |
| Summary | 18 / 18 / 18 | 18 | 対象外 | 対象外 | 対象外 |

Memory対象18件の基準nDCG@10は1.0000。Archiveの訂正根拠は基準6件中5件が検索上位5枠から外れた。必要事実は通常履歴またはMemoryにも供給されており、検索不成功とContext欠落を混同しない。この弱点は保持したが、heldout結果から設定やGoldを変更していない。全106試行に評価無効・未判定Sourceの黙示0化はなく、意味判定は106件ともREVIEW_REQUIRED。引用が必要な12件では、意図的に引用しない合成回答の引用欠落を検出した。

hybrid追加18件では実装済みDense検索経路と費用台帳を合成Embeddingで通した。これは実Embeddingの改善確認ではない。`methods`、coverage、元の順位、診断順位を各trialに保持し、lexicalのみへのdegradeも結果のまま集計する。

### Summary off／auto

主比較18組の実際の圧縮前履歴digestが全て一致し、DB／Vaultは独立。autoの初回6件で生成、再利用6件でSummary追加生成0、訂正後6件で失効・再計画／生成を確認した。各チェックポイント3事実、合計54事実が実際の圧縮対象へ入り、保護された通常履歴からは供給されないことを検証した。offは18件ともSummary生成0。

固定prefixを維持するため、出力・receipt保存後に評価ターンの入力／回答だけを通常の削除経路で次回履歴から除き、原資料と生成済みSummaryの由来は保持する。継続会話6試行ではこの削除をせず、`continued_conversation`として別に保存した。`inputDigest`はfixture prefix、`rawHistoryDigest`は選択された圧縮前履歴、`providerInputs[].digest`は実際の送信内容を識別する。

両armの実API費用は0円。合成token数・合成Summaryを使って、実モデル品質、費用削減額、損益分岐を推定しない。集計の`ΔC(n)`はこの理由でN/Aとする。実測再開後はSummary生成・再利用・再生成・不採用・失敗を含め、未確定Usageがなければ計算できる。

### 段階別費用と採用判断

| 実工程 | 状態 | 今段階のAPI費用 | 累計 | 未確定呼出し／予約 | 次に利用可能な暫定予算 |
|---|---|---:|---:|---:|---:|
| S0 実装・オフライン検証 | COMPLETED | 0円 | 0円 | 0件／0円 | 1,000円 |
| S1 実疎通・実索引 | PAUSED（user_paused） | 0円 | 0円 | 0件／0円 | 1,000円 |
| S2 dev実評価 | PAUSED（user_paused） | 0円 | 0円 | 0件／0円 | 1,000円 |
| S3 実測に基づく調整 | PAUSED（user_paused） | 0円 | 0円 | 0件／0円 | 1,000円 |
| S4 heldout実評価 | PAUSED（user_paused） | 0円 | 0円 | 0件／0円 | 1,000円 |
| S5 集計・ローカル性能・一覧 | COMPLETED（実品質判断は保留） | 0円 | 0円 | 0件／0円 | 1,000円 |

上限1,000円はCLIの暫定値。Provider残高UNKNOWN、請求実額未照合。外部呼出しがないためAPI費用0円と断定できる。合成CLI内のS1～S4というラベルは実行制御の模擬通過であり、この表の実Provider工程の完了を意味しない。価格・為替は合成JPY／1、live候補のUSD／ECB snapshotは未使用。

今回の採用判断は **検索・Context・Summaryの現行設定を維持**。初期Memory検索は現行lexicalを継続し、hybrid採用は実Embedding比較まで保留。Summary autoの既存opt-inと適合条件を維持し、全Personaへの自動有効化や閾値変更は行わない。検索各5件、Context予算、入力16,384／出力2,048、保護件数・圧縮条件・validator versionは変更しない。hybrid、Summary auto、decision／Workerの品質や実費改善は確認できていない。採用実モデルも未決であり、転送が告知された旧モデルを本稼働推奨とはしない。

性能は10万MessageのHTTP検索各30回でlexical p95 424.47ms、approx 488.36ms。一方、索引単体mixed検索p95 1,304.76msは既存1秒目安を超えた。いずれもLinux Cloud機器上の有限標本で、対象機器の最終確認は残る。通常操作との並行負荷・INDEX_LAGGINGを除外せず記録した。今回の106試行のE2E分位点には合成生成と検証作業との同時負荷が含まれ、実API遅延の指標ではない。

この初回記録時点の停止理由は利用者の実測保留指示であり、残高不足・クォータ・キー不足ではなかった。本節の `user_paused` と費用0円は当時の記録を保持したものであり、今後の実測開始条件は冒頭の最新方針を適用する。既に有料送信済みの同一評価を再開する場合は、同じ計画・共通台帳を指定して`resume`を使う。価格変更や結果不明attemptの保持予約を勝手にリセットしない。本稼働前の残作業は[確認一覧](map-data-memory-preproduction-checklist.md)へ集約した。

## PR #43監査修正（F-01～F-04）

本節は前回修正 `090e9e9` と文書HEAD `2d743a4` の記録である。評価器99件・全体2,661件とreport v2は、その時点の証跡であり、今回のF-01-R1／F-04-R1修正後の検証結果へ読み替えない。

対象は監査HEAD `4d466147db8fffbf16c97b05e916bc3ad78edf07`、base `5725770f711553ca38fd18a98f327b2f767775da`。今回の修正は評価用の引用annotation、費用表示、dataset束縛、停止・再開記録に限定する。標準fixture、Gold、split、106試行matrixを良い結果へ変える修正は行わず、製品の公開DTO、DB schema、SourceRef、通常検索5枠／診断10枠は維持する。

| 指摘 | 再現条件と修正内容 | 主な変更先 | 回帰確認 |
| --- | --- | --- | --- |
| F-01 引用の根拠対応 | 「上限30件」の回答が会場だけを述べるS1を引用し、別SourceのGoldを添えても引用PASSにしない。実供給の絶対範囲抜粋とfactの対応を検証し、OR／ANDのgroup充足を引用集合で判定する | `annotations.ts`、`scoring.ts` | `test/mem3-eval-scoring.test.ts`。正しい引用、異Source／版／digest／範囲、空の未判定、複数Source、補足引用を確認 |
| F-02 費用内訳 | 模擬生成3円＋通常query2円＋document7円＋診断query5円を、通常5円・索引7円・診断5円・総額17円として保存出力へ残す。通常実行のSummary差に診断費用を混ぜない | `costs.ts`、`reports.ts`、`cli.ts` | 重複排除、未知用途、Usage／結果不明、未配分保持予約、旧内訳欠落、診断だけの費用差を確認 |
| F-03 dataset束縛 | Gold範囲を変えないSource末尾の補足、標準にないscenario IDを含む有効なcustom datasetを実行・再採点できる。選択scenarioを必須にし、保存planだけで再採点する | `dataset.ts`、`runner.ts`、`scoring.ts` | `test/mem3-eval-runner.test.ts`、`test/mem3-eval-dataset.test.ts`。元customファイルなしの再採点とhash／本文／版／digest／scenario不一致の拒否を確認 |
| F-04 停止理由とresume | 予算不足の先頭trialだけを停止として保存し、未送信と証明できる対象を明示resumeで再試行する。mock query429のProvider原因と結果不明を両方残し、全体stop解除後も消さない | `cli.ts`、`reports.ts`、既存budget制御 | 106中1件の予算停止、残る105件の未着手、同じ予算内の正規settle後再開、intent再送禁止、非予算例外を確認 |

### 新旧の採点・集計と保存証跡

F-01の採点契約は `mem3-scorer-v2`。引用annotationの `citedSourceExcerpts` は `{start,end,text}` の配列で、空配列はREVIEW_REQUIREDテンプレートで許容される。旧 `mem3-scorer-v1` annotationへ版番号だけを付け替えず、実引用原文の確認が不足する判定は追加レビューを必要とする。新版テンプレートの作成はレビュー完了を意味しない。

F-02／F-04の集計契約は `mem3-report-v2`。trialの `costBreakdown.buckets` と各集計行の `costs.buckets` は `runtime`／`indexing`／`diagnostic`／`unclassified` を持つ。確認済みの部分額は `knownConfirmedJpyMicros`、全額不明は `confirmedJpyMicros: null` として区別し、用途に配分できない保持予約は `unallocatedRetainedJpyMicros` に残す。旧記録で内訳だけが欠ける場合は既知の総額を分類不明へ保持し、通常・索引・診断の額を0と断定しない。Summary比較は `costBasis: runtime_only` とし、syntheticは比較対象外のままとする。

修正前の生成コードcommit `bbc96f02855b5286f480c63a180ed42a136a8299`、plan hash `b007e7b2f1eb04095938403f156141e5a9331e0443b00a4bc26c4b3af99039b7`、dataset／split／rubricの版とhashは、初回実装の記録と保存planを維持する。再採点ではこれらを生成時の出所として保持し、今回のscorer／report版と処理commitを別に記録した。修正実装と再採点のcommitは `090e9e949b8866f2091ac3458ce64ec742c4895c`、`processingCodeHash` は `657c484dad01dc8ea0dcc81c008796ad64635fe1f4d4e64e14e5c20da4882e3d`。古いplanのimplementation hashを書き換えていない。run／resumeは既存の実装hash検査を維持し、score／reportだけで新しい結果を生成した。

保存済み106試行は `/workspace/work/mem3c-evaluation/synthetic/` に存在する。旧 `scores.json`／`report.json`／`report.md`、annotationテンプレート等114ファイルを同rootの `reanalyses/pr43-original-4d466147/` に退避し、新しいテンプレート・score・reportをオフラインで作成した。CLIの自動退避先は同rootの `analysis-history/`。退避manifest `preservation-manifest.json` のSHA256は `8205847217864b0198d293c66340c4c969dd22f93c13646c3b7a07d551033fe1`。106trialとplan／checkpoint／cost-checkpoint／evaluation-bindingの合計110実行ファイル、退避114ファイルの内容が変わっていないことを照合した。原回答、Source、Usage、台帳、checkpointを新しい値で補完せず、旧記録の欠落は未知として残す。

新版の再採点・再集計は2026-12-01 14:01（日本時間）に完了した。予定106、実行完了106、構造採点106、意味未確定106、評価無効0。回答の再生成は行っていない。新しい `scores.json` のSHA256は `cef441b8e91f2e0614d115492385bf81e1e0bb2b5444c28fa767b81b27da6e3e`、`report.json` は `616141b0b9333a8f2d0afc046ed41952f05079a42b0aefdab0d80a5b30c260cf`。実API費用、保持予約、結果不明呼出しはいずれも0。意味未判定を減らすこと、実モデル品質や実費削減を示すことは、この監査修正の完了条件に含めない。

新版の `evidence-index-v2.json` は1,038ファイルのhashを記録し、旧indexは退避先へ残した。原証跡と新旧集計を含む保管用bundleは `/workspace/work/mem3c-evaluation/synthetic-evidence-pr43-v2.tar.gz`、SHA256は `eeb0f53386302e936eae0cd07d2639d2e2f43e9d8fae226ae08b2310dd655887`。Summary比較は固定prefix6シナリオと継続会話1シナリオの計7組・21点を再集計したが、全てsyntheticのため実費比較可能な点は0で、損益分岐は引き続きN/Aとする。

修正実装commit `090e9e9` に対する検証は以下のとおり完了した。初回の70件／2,614件を修正後の成功件数として転記していない。実行時には実Providerキーをプロセスから除外し、外部Provider送信を拒否した。各試験の模擬transportはこの外部送信禁止とは区別する。

| 確認 | 修正後の結果 | 証跡 |
| --- | --- | --- |
| `npm run typecheck` | 成功、11.01秒 | `work/mem3c-pr43-corrections/typecheck-final.log` |
| `npm run test:mem3-eval` | 99成功、失敗・skip・cancel 0、27.178秒 | `work/mem3c-pr43-corrections/mem3-eval-final.log` |
| `npm test` | 2,661成功、失敗・skip・cancel・todo 0、666.756秒 | `work/mem3c-pr43-corrections/npm-test-final.log` |
| `npm run build` | 成功、3.625秒 | `work/mem3c-pr43-corrections/build-final.log` |
| 保存106試行のscore／report | 新版で106件再集計、意味未確定106、評価無効0、外部API 0 | `work/mem3c-pr43-corrections/score-v2.log`／`report-v2.log` |
| 原証跡と退避の保持 | 110実行ファイル・114退避ファイルに変更0 | `work/mem3c-pr43-corrections/preservation-verification.json` |

修正後の小集計は [PR #43監査修正の検証証跡](benchmarks/map-mem-3c-pr43-corrections.json)。4コマンドの実数と処理commit、保存結果の新版・hash、原証跡の保持、F-01～F-04の受入確認をまとめた。詳細ログの実行日時・終了コード・所要時間は `work/mem3c-pr43-corrections/validation-commands.json` に保存した。評価器試験は全体試験にも含まれるため、99件と2,661件を足した数を試験総数として扱わない。修正後HEADを再監査へ渡せる状態であり、PRのマージ判断は利用者が行う。

### 費用と後続工程

この前回修正・mock試験・保存結果の再採点による外部Provider実API呼出しは0件、追加実費は0円。模擬台帳の17円等を累計実費へ加えない。この時点の実測状態は `user_paused`、請求照合は `UNRECONCILED`、Provider残高は `UNKNOWN`。CLI暫定上限1,000円、より低い明示上限、共有累積台帳、保持予約と再送抑止を変更していない。

後続は、PR #43追加修正とオフライン検証、修正後HEADの再監査と利用者によるマージ判断、対象モデル対応の別PRへ進む。今後の小規模dev実測には追加の再開承認待ちを設けず、冒頭の技術条件を満たす1モデルから始める。Hydrogenは後続の最初のdev実測候補として扱い、このPRでモデルID・能力・Thinking・応答modelVersion・料金を先行実装しない。

## PR #43追加修正v1.1（F-01-R1／F-04-R1）

対象は再監査HEAD `2d743a4a12b188c86bdfbe38c940e7b21c500804`。引用採点本体、4区分の費用内訳、custom dataset、予算停止trialとresume、通常queryの429原因保持は維持し、以下の2件を保存出力と模擬transportで検証する。標準60ケース、40／20 split、Gold、106試行matrix、共有累積予算、送信前予約、結果不明の再送抑止は変更しない。

| 指摘 | 修正した契約 | 回帰確認 |
| --- | --- | --- |
| F-01-R1 report入口の採点版 | `cli.ts` で非空の保存scoreはトップレベルと全trialが現行 `mem3-scorer-v2` の場合だけ集計する。旧版・版欠落・未知版・混在を、reportの退避・上書き前に拒否する | `test/mem3-eval-plan.test.ts`。未作成／正常な空scoreの進捗report、現行scoreの品質集計、旧誤引用PASSの拒否、壊れた保存形式とplanHash不一致の拒否、拒否前後の成果物・退避一覧の不変 |
| F-04-R1 診断結果不明 | `reports.ts` でtrialの `evaluationStopReason === TRANSPORT_OUTCOME_UNKNOWN` を結果不明の判定へ加え、該当理由が複数でもtrialごと1件とする | `test/mem3-eval-transport-path.test.ts`、`test/mem3-eval-costs.test.ts`。診断queryだけ429で、予定1・通常回答完了1・失敗0・Provider障害1・結果不明1。JSON／Markdown一致、全体stop解除後の再集計、保持予約と原証跡不変、追加送信0 |

採点ロジックは `mem3-scorer-v2` を維持し、report契約を `mem3-report-v3` へ更新する。生成コードの `reportCodeVersion` と入力scoreの版を区別する。非空の現行scoreは `scoringStatus: CURRENT` と実際の `scorerVersion` を記録し、score未作成／正常な空配列は `scoringStatus: UNSCORED`、トップレベルと `scoreProvenance` の `scorerVersion: null`、Markdown「未採点」として表示する。存在するファイルの `scores` 欠落・非配列を空配列へ補完しない。

拒否は、版の不一致を `SCORE_VERSION_REQUIRES_OFFLINE_RESCORING`、保存形式不正を `SCORE_DATA_INVALID`、plan不一致を `SCORE_PLAN_MISMATCH` で区別する。checkpointの読込み、集計、退避・書込み前に検査し、拒否時は既存成果物とファイル一覧を保持する。復旧は保存回答からオフライン `score` を行い、その後 `report` を行う。annotationの版番号だけを付け替えず、F-01で必要な原文レビューを行う。旧誤引用PASSの回帰fixtureは `test/fixtures/mem3-eval-regressions/legacy-wrong-citation-score-v1.json` に固定し、標準60ケースから分けた。

完了件数、Provider障害件数、結果不明件数は別の観測軸である。通常回答後の診断だけが結果不明なら回答のCOMPLETEDを保ち、診断operation、Usage、保持予約を変更しない。既存score／report退避を維持し、今回のために106回答を新規生成しない。

実装修正commitは `54e21f80daae15b03ccf6eb1a2cc113af99f29ec`。2026-12-01 15:02（日本時間）に、保存済み106試行へ `report` のみを実行し、report v3へ再集計した。scorer v2は変更していないため、再採点・annotation更新・回答再生成は行っていない。予定106、完了106、採点済み106、意味未確定106、評価無効0、結果不明0を確認した。これはsyntheticの保存結果であり、実モデル品質の確認ではない。

生成時の `codeCommit` は `bbc96f02855b5286f480c63a180ed42a136a8299`、入力scoreの `scoreProvenance.processingCodeCommit` は `090e9e949b8866f2091ac3458ce64ec742c4895c`、今回のreport処理は `54e21f80daae15b03ccf6eb1a2cc113af99f29ec` として分離した。今回の `processingCodeHash` は `3186f425faa75a48be85d059f55f4864680c907330dc79d9fe3e2c92e9a6eacb`。plan・dataset・split・rubricの版とhashは前回記録を維持し、旧planのimplementation hashを改変していない。

生証跡は引き続き `/workspace/work/mem3c-evaluation/synthetic/`。更新前の出力等115ファイルを同rootの `reanalyses/pr43-v1.1-base-2d743a4/` に退避し、退避manifestのSHA256は `eb7373e633cfa21e02672167f92a677f14f3b33468ee899f4b0bbcd2b8572c05`。保護対象の既存1,262ファイル、106trial、106annotationテンプレート、保存score106件、共有累積台帳に変更はない。変更はreport JSON／Markdown、新規作成はそれらの自動退避2ファイルだけで、未予定の追加ファイルは0。検証記録は `work/mem3c-pr43-v1_1/preservation-verification.json`。

`scores.json` のSHA256は従来の `cef441b8e91f2e0614d115492385bf81e1e0bb2b5444c28fa767b81b27da6e3e` を維持し、新しい `report.json` は `e9635e375caae0a214c25106dbc6822f95071ece74480957d25d0efabe4685b8`。採点入力は `CURRENT`／`mem3-scorer-v2`、report版は `mem3-report-v3` として記録した。

新版の `evidence-index-v3.json` は1,038ファイルのhashを記録する。保管用bundleは `/workspace/work/mem3c-evaluation/synthetic-evidence-pr43-v1.1.tar.gz`、SHA256は `6b513decde574f55815f342e6719839581a025a09654fbdb2a3b9164cdd4d4c3`。旧index・bundleと前回の採点記録も保持し、新しいreportだけで過去の証跡を置き換えない。

| 検証 | 今回の実行結果 | 証跡 |
| --- | --- | --- |
| `npm run typecheck` | 成功、9.4秒 | `work/mem3c-pr43-v1_1/typecheck-final.log` |
| `npm run test:mem3-eval` | 108成功、失敗・skip・cancel・todo 0、24.171秒 | `work/mem3c-pr43-v1_1/mem3-eval-final.log` |
| `npm test` | 2,670成功、失敗・skip・cancel・todo 0、652.091秒 | `work/mem3c-pr43-v1_1/npm-test-final.log` |
| `npm run build` | 成功、6.058秒 | `work/mem3c-pr43-v1_1/build-final.log` |
| 保存106試行のreportのみ再実行 | report v3／scorer v2、意味未確定106、評価無効0。元score・artifact・annotation・台帳を維持 | `work/mem3c-pr43-v1_1/preservation-verification.json` |

今回の小集計は [追加修正v1.1の検証証跡](benchmarks/map-mem-3c-pr43-additional-corrections-v1.1.json)。4コマンドは修正実装 `54e21f8` で成功し、前回の99件／2,661件とは区別した。評価器108件は全体2,670件にも含まれるため加算しない。実行日時・終了コード・所要時間は `work/mem3c-pr43-v1_1/validation-commands.json` に保存した。

F-01-R1の独立確認は13ケース（拒否9・未採点reportの許容4）で成功し、拒否時の成果物・退避一覧不変を確認した。証跡は `work/mem3c/audit-v11-report-gate.json`。診断429を含むtransport経路6件も成功し、通常回答完了1・Provider障害1・結果不明1、重複加算なし、全体stop解除後も同じ分類、report前後のartifact／checkpoint／台帳不変と追加送信0を確認した。証跡は `work/mem3c/audit-v11-transport.log`。この診断mockでの確認額0.000023円・保持予約2.003255円は模擬台帳上の値であり、実費や実予約へ加算しない。

今回の追加修正・最終検証・保存結果の再集計は外部API呼出し0件、追加実費0円で完了した。確認済み累計実費0円、未確定呼出し0件、実測用の保持予約0円。暫定上限1,000円と既存の低い明示上限の優先は維持し、請求実額は未照合、Provider残高はUNKNOWNのまま。現在の実測未開始理由は対象モデルへの対応・設定確認の未完了であり、追加の許可待ちではない。将来の実測許可と、この追加修正での外部送信0件を分けて扱う。修正後HEADを再監査へ渡し、マージ判断は利用者が行う。
