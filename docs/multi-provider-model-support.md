# Issue #53 生成モデルと料金のスナップショット

2026年12月4日（日本時間）に各社の公開仕様を照合した。以下はグローバルの標準処理、テキスト入出力、同期の単発呼び出しに適用する。モデルAPIや請求明細を使った検証は行っていない。ホスト設定例と、読み込ませるモデル別単価は次のファイルにある。[READMEの設定例](../README.md#selecting-providers-for-fixed-serial-workers)・[料金JSON](multi-provider-pricing-2026-12-04.json)

## モデルと呼び出し先

| MAPでの用途 | 明示provider / model | 直接POSTするエンドポイント | モデルのThinking／effort（太字が既定） | 公開トークン上限 |
| --- | --- | --- | --- | --- |
| Supervisor | `google` / `gemini-4-hydrogen` | `generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent` | low・medium・**high**・xhigh | 入出力合計1,048,576、同期出力65,536 |
| 固定Worker | `google` / `gemini-3.1-flash-lite` | `generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent` | **minimal**・low・medium・high | 入力1,048,576、出力65,536 |
| 固定Worker | `openai` / `gpt-6-luna` | `api.openai.com/v1/responses` | none・low・**medium**・high・xhigh・max | 入出力合計1,050,000、入力922,000、出力128,000 |
| 固定Worker | `openai` / `gpt-6.1-terra` | `api.openai.com/v1/responses` | none・low・**medium**・high・xhigh・max | 同上 |
| 固定Worker | `anthropic` / `claude-haiku-5-5` | `api.anthropic.com/v1/messages` | low・**medium**・high・xhigh・max | コンテキスト1M、出力128K |

MAPではOpenAI・Anthropicを `fixed_serial` Workerに限り、effortの選択肢をlow・medium・highに絞る。Responsesには `reasoning.effort`・`max_output_tokens`・`store:false`、Messagesには `thinking.type=adaptive`・`output_config.effort`・`max_tokens` を送る。どちらも返却された本文のうち最終回答のテキストだけを使う。Flash-Liteの旧設定 `thinkingBudget: 0` は `thinkingLevel: minimal` に変換する。Hydrogen・3.8 Flashにはminimalを許可しない。[Luna](https://developers.openai.com/api/docs/models/gpt-6-luna.md)・[Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra.md)・[Haiku](https://platform.claude.com/docs/en/models/haiku-5-5/overview)・[Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort)・[Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen)・[Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite)・[Gemini thinking](https://aistudio.google.com/docs/thinking?generate-content=true)

モデルの公称上限より小さいMAPの上限を先に適用する。新しいWorkerアダプターは、送信するSystem指示と各テキストのUTF-8バイト数に、メッセージやパーツの余裕を加えて入力を見積もる。16,384を超える見積もりは送信前に拒否する。この値は保守的な受入基準であり、精算には応答の実測Usageを使う。通常の出力上限は2,048トークンで、内部の推論もこの枠を使う。

## 標準料金と計数

以下の単位はUSD／100万トークン。JSONには同じ単価を整数のmicro-USD／100万トークンで保存する。

| モデル | 通常入力 | キャッシュ読取 | 短期書込 | 長期書込 | 出力（推論を含む） |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hydrogen | 1.50 | 0.075 | — | — | 7.50 |
| Flash-Lite | 0.25 | 0.025 | — | — | 1.50 |
| Luna（入力272,000以下） | 0.10 | 0.01 | 0.125（30分） | 対象外 | 0.50 |
| Terra（入力272,000以下） | 1.00 | 0.05 | 1.25（30分） | 対象外 | 5.00 |
| Haiku（入力100,000以下） | 0.10 | 0.01 | 0.125（5分） | 0.20（1時間） | 0.50 |

- **Google** は `promptTokenCount` 内の `cachedContentTokenCount` に読取単価を適用する。出力課金は `candidatesTokenCount` と `thoughtsTokenCount` の和。Hydrogenは暗黙キャッシュを使い、この構成はFlash-Liteでも明示キャッシュストレージを作成しない。[Gemini料金](https://aistudio.google.com/docs/pricing)
- **OpenAI** は `service_tier: "default"` と `prompt_cache_options: {mode: "implicit", ttl: "30m"}` を使う。通常入力は `input_tokens` から `input_tokens_details.cached_tokens` と `cache_write_tokens` を引いた値。書込のTTL別内訳が返った場合は30分書込の合計と突合する。12時間書込は通常入力の2.5倍だが、この構成では指定しない。出力は `output_tokens` で精算し、内数の `output_tokens_details.reasoning_tokens` は加算しない。入力272,000超では、そのリクエスト全体の入力・キャッシュ単価は2倍、出力単価は1.5倍。MAPの入力制限によりこの料金帯は送信対象外となる。[OpenAIキャッシュ](https://developers.openai.com/api/docs/guides/prompt-caching.md)・[Luna料金](https://developers.openai.com/api/docs/models/gpt-6-luna.md)・[Terra料金](https://developers.openai.com/api/docs/models/gpt-6.1-terra.md)
- **Anthropic** は `service_tier: "standard_only"` と `inference_geo: "global"` を指定し、`cache_control` を追加しない。総入力は通常入力 `input_tokens`、読取 `cache_read_input_tokens`、書込 `cache_creation_input_tokens` の和。書込合計を `cache_creation` の5分・1時間内訳と突合し、各区分に一度だけ単価を掛ける。出力はThinkingを含む `output_tokens`。キャッシュを含む総入力が100,000を超えると、そのリクエスト全体で表の全単価が5倍となる。MAPは送信前にこの料金帯を除外する。[Haiku料金](https://platform.claude.com/docs/en/about-claude/pricing)・[キャッシュの計数](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)・[Service Tier](https://platform.claude.com/docs/en/api/service-tiers)・[推論地域](https://platform.claude.com/docs/en/manage-claude/data-residency)

各物理Callは自身の料金スナップショットを使い、入力上限×最大入力単価と出力上限×出力単価の和を1 micro-USD単位で切り上げて予約する。たとえば入力16,384・出力2,048なら、1回の予約はHydrogen 39,936、Flash-Lite 7,168、Luna 3,072、Terra 30,720、Haiku 4,301 micro-USDになる。Worker個別の出力上限とRun全体の予算は別途適用する。Usage欠落や不整合、通信結果不明の場合は予約を保持する。応答版が要求したモデルから変わった場合は実測版を区別し、要求モデルの料金や評価結果として確定しない。次の固定Workerは許可済みの先行報告を利用できる。Supervisorの公開回答にPrivate報告を渡す機能は別工程で扱う。
