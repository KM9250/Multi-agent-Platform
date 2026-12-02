# MAP Gemini 3.8 Flash／Gemini 4 対応

更新日：2026年12月2日（日本時間）。基準main：`ca15ecf3830c07551e249a9f3b7ea9b42df8bd54`（PR #43マージ）。

## 完了範囲と実測の状態

Gemini 3.8 Flashと、一般のGemini Developer APIで公開されているGemini 4のHydrogen／Neon／Carbon／Argonを追加した。対象は既存のGenerateContentによる、上限付きのPersona回答・Decision・固定Worker・Memory・Rolling Summaryである。モデル選択UI、設定保存、Context manifest、Provider、モデル別料金、MEM-3C評価器を同じ能力定義へ接続した。

新しい実装はmock transportで検証した。12月2日の指示書v1.1による初回S1は通信結果不明となったが、v1.2で許可された一度限りの追加測定を同じ共有台帳で実施し、**新campaignのdev 6件は測定・採点完了**。実応答版は7呼出しすべて `gemini-3.8-flash`、完全UsageとSTOPを確認した。回答意味は5/6合格、D01はGoldの発言時刻を省略して不合格。C01のArchive取得不足も残す。[追加測定結果・復旧証跡](map-gemini-dev-smoke-proxy-recovery-01.md)を参照。

確認済み累積費用推計は¥2.051674、旧通信結果不明1件の保持予約は¥319.276667、利用可能予算は¥678.671659（上限¥1,000）。請求実額は未照合。[旧測定結果](map-gemini-dev-smoke-results.md)と旧archiveは維持し、旧attemptの未送信・費用0を推定していない。今回の測定は3.8 Flashの小規模devだけで、Gemini 4全モデル、本番品質、Summary off／autoの費用効果の検証ではない。

v1.2の一度限りの追加M01と残り5件の許可範囲は完了した。過去の `user_paused` と旧不明記録は履歴として保持する。新しい結果不明・保持予約はなく、旧不明予約だけが継続する。PRのマージは利用者が行う。

## モデル能力と料金

[公式モデル一覧](https://aistudio.google.com/docs/models)の明示IDを使う。未知のGemini 4派生名、latest alias、Cloud限定モデルはこの能力定義へ推測で追加しない。

| 明示モデルID | Thinking選択肢 | モデル既定値 | 直接・非stream RESTの単発出力上限 | Standard入力／出力／cached入力（USD／100万token） |
| --- | --- | --- | ---: | --- |
| `gemini-3.8-flash` | low・medium・high | medium | 65,536 | 0.75／3.75／0.075 |
| `gemini-4-hydrogen` | low・medium・high・xhigh | high | 65,536 | 1.50／7.50／0.075 |
| `gemini-4-neon` | low・medium・high・xhigh | high | 65,536 | 3.00／15.00／0.15 |
| `gemini-4-carbon` | low・medium・high | medium | 32,768 | 4.00／20.00／0.20 |
| `gemini-4-argon` | low・medium・high | medium | 32,768 | 4.00／20.00／0.20 |

料金出典：[3.8 Flash](https://aistudio.google.com/docs/models/gemini-3.8-flash#pricing)、[Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen#pricing)、[Neon](https://aistudio.google.com/docs/models/gemini-4-neon#pricing)、[Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon#pricing)、[Argon](https://aistudio.google.com/docs/models/gemini-4-argon#pricing)。Carbon／Argonは2026年12月1日の改定後単価。3.8 Flashは2027年1月1日から入力1.50／出力7.50／cached入力0.15へ変更予定のため、同モデルのsnapshotは12月31日00:00 UTCをMAP側の再確認期限とする。これはGoogleの請求切替時刻を特定したものではない。

出力料金にはThinkingを含む。税・決済手数料・請求書との差は未照合。評価器の円換算は、従来から保存している2026年11月30日のECB参考値、USD 1 = JPY 159.638333027355を固定して使い、最新為替や実際の決済レートとは表示しない。新しい5枚の価格snapshotは `test/fixtures/mem3-eval/pricing-gemini-*-2026-12-01.json`。過去の `pricing-live.json` は変更しない。

Thinkingの根拠は[GenerateContent用Thinkingガイド](https://aistudio.google.com/docs/thinking?generate-content=true)、単発上限は[long decodeガイド](https://aistudio.google.com/docs/long-decode?generate-content=true)。Gemini 4は入力・Thinking・可視出力を合計1,048,576tokenに収める。3.8 Flashは入力1,048,576、出力65,536の別枠である。MAPの入力・総token・呼出し・費用上限は引き続き別途適用される。

## 設定と保存の互換性

- Persona／Workerに `thinkingLevel` を追加。新5モデルは数値 `thinkingBudget`（0を含む）を拒否し、budgetとlevelの併用も拒否する。API側の非推奨budget自動変換へ依存しない。lowはThinking無効を意味しない。
- 回答・Memory・Workerには指定level、未指定ならそのモデルの既定levelを使い、実効値をmanifestへ保存する。Decision／Summaryはlowを明示する。Summaryの再利用digestにもこの設定を含める。
- 旧2.5系の数値budget、既存Persona、過去revision、旧importを維持する。モデル変更時は `thinkingBudget: null`／`thinkingLevel: null` で不要な設定を明示解除する。UIはこの解除を保存要求へ含める。
- 新規Personaの既定モデルは3.8 Flash、既定Thinkingはmedium。保存済みPersonaを自動で書き換えない。Host allowlistにないモデルは送信できない。
- 現行UIの生成はサーバー経路。残存する旧SDK helperも新levelのpayloadへ合わせたが、ブラウザーへAPIキーを配置する運用へ戻さない。

## Hostのモデル別料金

新モデルを含む複数モデルを許可する場合は、`MAP_MODEL_PRICING_JSON` に**全allowlistモデル**の価格を設定する。全モデルで同一通貨を使い、未登録モデルがdefaultモデルの単価を流用することを防ぐ。

```bash
export MAP_PROVIDER=gemini
export MAP_MODELS=gemini-3.8-flash,gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon
export MAP_DEFAULT_MODEL=gemini-3.8-flash
export MAP_MODEL_PRICING_JSON="$(cat docs/examples/gemini-model-pricing-2026-12-01.json)"
export MAP_MAX_OUTPUT_TOKENS=8192
```

この例は料金・モデル設定部分だけであり、既存のデータroot、認証、TLS等は[Host運用手順](map-data-1-runbook.md#real-provider-and-tls-configuration)に従う。キーはサーバーの実行環境へ安全に注入する。JSON例はUSDのmicro単位であり、円のmicro単位へ読み替えない。

1モデルだけの従来Hostでは `MAP_PRICING_VERSION`、`MAP_INPUT_MICROS_PER_MILLION`、`MAP_OUTPUT_MICROS_PER_MILLION` を引き続き使用できる。cached割引を反映する場合は `MAP_CACHED_INPUT_MICROS_PER_MILLION` を指定する。未設定の場合、cached入力も通常単価で保守的に計算し、その計算方法をreceiptへ残す。

送信前予約はcache hitを仮定せず、応答後の精算では `promptTokenCount` からcache分を一度だけ分離し、`candidatesTokenCount + thoughtsTokenCount` を出力料金で計算する。通常呼出し、検索前のanswer hold、固定Worker、Summary前の必須費用確保も対象モデルの単価を使う。価格有効期限は送信直前にも再確認する。

既存の標準出力上限2,048は保持する。`MAP_MAX_OUTPUT_TOKENS` または評価planで明示した場合に限り上限を変更でき、MAPの最大65,536とモデル別REST上限の両方を検証する。これはThinkingと回答の合計枠である。今回の新モデル用評価planは8,192を明示し、その枠を送信前予約へ含める。低い上限で空回答／`MAX_TOKENS`が出ても、上限を自動拡大しない。

## 応答モデルの記録と追加送信の抑止

要求モデルと実応答の `modelVersion` を別欄で保存する。欠落時に要求モデル名を代入しない。`responseId`、Providerのfinish reason、Usage、使用価格snapshotもcall単位で保持する。既存の `usage_json` receiptへmetadataを追加するため、DB schemaの変更や過去記録の推測補完は行わない。[応答フィールドの公式仕様](https://aistudio.google.com/api-reference/generate-content)

評価planでは `expectedModelVersions` を固定する。初期値は明示要求IDそのもの。`--expected-model-versions` で確認済みの版を明示できるが、prefix一致だけで未知版を許可しない。これは不一致が誤ルーティングの確定証拠だという判定ではなく、今回の評価条件が未確認だという扱いである。

初回応答の版が欠落または未確認なら、回答・Usageを保存したうえで評価無効として停止し、後続の生成・Embedding・診断送信を抑止する。未確認モデルの料金に依存して予算を解放せず、未確定部分の予約を保持する。保存planの版番号・hashを書き換えて再開しない。版の根拠を確認し、必要なら同じ共有台帳で理由を記録した新planを作る。不明attemptを自動で再送しない。

`CONTINUATION`／`continuationToken`にも自動追従しない。不完全出力とUsageを記録する。複数hopを扱うlong decode、Interactions API、native tool実行の追加は本変更の範囲外である。

## 小規模dev実測

共通live台帳とキーを参照できる環境で実行する。最初は3.8 Flash／lowとし、devのMemory・Archive・日付・訂正・情報不足・Summary各1件、計6件へ限定する。Summaryはinitialだけを選び、heldoutは使用しない。

`MAP_EVAL_LEDGER_DIR` は共通live台帳の**実際の絶対パス**、`MAP_EVAL_OUTPUT_DIR` はcheckout外かつ台帳と包含関係のないcampaign保存先へ設定する。既存台帳があれば引き継ぎ、未送信・費用0・不明0・保持予約0の証跡がある初回は、判断根拠を保存して通常のplanに初期化させる。手書きJSONやsynthetic/mock台帳の転用はしない。過去に実送信があるのに台帳がない場合は復旧が必要で、空台帳で支出・保持予約を消してはいけない。

今回の初回作成とv1.2の追加測定は完了し、共通パスは `/workspace/work/mem3c-evaluation/ledger/live` に固定した。共有stopは理由を記録して解除済みだが、旧不明attemptと全額予約は未解決のまま保持している。以下は一般手順であり、完了済みの新planを作り直したりM01を再送したりしない。[今回の結果・正本台帳の復旧と再集計](map-gemini-dev-smoke-proxy-recovery-01.md)を参照する。

Cloudの既存HTTP(S) proxyをNodeのfetchで使う場合、今回のNode v24.19.0では `NODE_USE_ENV_PROXY=1` が必要だった。環境のproxy変数とCAを継承し、TLS検証を維持する。認証不要のHTTP接続確認はモデル・キーの利用成功を保証しない。

```bash
npm run eval:mem3 -- plan \
  --mode live \
  --model gemini-3.8-flash \
  --thinking-level low \
  --max-output-tokens 8192 \
  --prices test/fixtures/mem3-eval/pricing-gemini-3.8-flash-2026-12-01.json \
  --ledger-dir "$MAP_EVAL_LEDGER_DIR" \
  --output "$MAP_EVAL_OUTPUT_DIR" \
  --scope dev-smoke

npm run eval:mem3 -- run \
  --mode live --plan "$MAP_EVAL_OUTPUT_DIR/plan.json" --through S1
```

S1は1ケース。要求・応答モデル版、Thinking、Usage、finish、費用、未確定予約を確認後、同じplanで残り5件へ進む。

```bash
npm run eval:mem3 -- run \
  --mode live --plan "$MAP_EVAL_OUTPUT_DIR/plan.json" --through S2

npm run eval:mem3 -- report --plan "$MAP_EVAL_OUTPUT_DIR/plan.json"
```

停止が記録されている場合は、原因を確認して既存の `resume --ack` を使う。追加のユーザー承認を条件にするものではない。送信不明のattemptを再送するための操作にも使わない。

共有台帳は価格snapshotを追記し、campaign／unitごとに使用価格hashを束縛する。モデルや為替snapshotが変わっても、過去の確定円額、未確定保持予約、停止理由、より低い明示予算、heldout使用履歴を保持する。元snapshotを上書きせず、JPY micro単位の累積値へ加算する。暫定上限1,000円と既存のより低い上限を維持する。

## 検証証跡

型チェック、build、全体回帰と外部送信遮断の結果は [モデル対応検証記録](benchmarks/map-gemini-model-support.json) を参照。Provider payload境界、設定保存、全purposeの実Coordinator経路、混成モデル料金、期限境界、共有台帳引継ぎ、モデル版不明時の停止をmockで確認する。実モデル品質や本番配置の確認とは区別する。
