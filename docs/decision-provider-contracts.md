# 判定 API のオフライン評価契約（Issue #54）

資料受付を題材に、回答すべき質問・担当外の依頼・受領へのお礼・対象が曖昧な投稿を各1件用意した。各ケースの日本語本文から同じ3問を組み立て、3社の生の応答形式を模した固定値を読み取る。実行結果の JSON には質問、候補、各社の回答、要求・応答モデル ID、Usage、結果の理由が残る。実モデルの精度は今回の評価対象外である。

## 再現手順

リポジトリのルートから Node.js 22.13 以降で実行する。2行目は比較結果の JSON を標準出力に書く。

```sh
env -u OPENAI_API_KEY -u GEMINI_API_KEY -u TYPESAFE_API_KEY npm run test:decision-providers
env -u OPENAI_API_KEY -u GEMINI_API_KEY -u TYPESAFE_API_KEY npm run --silent eval:decision-providers
```

CLI はメモリ内の模擬応答と試験用キーだけを渡す。実 Provider への送信は0件、実費は0円。新規ケースは `test/decision-providers/dev-cases.ts` にあり、N0/N1、MEM-3 の106試行、既存の heldout から独立している。メインアプリ、GenerationCoordinator、Worker、Persona、費用台帳との接続は対象外とした。

## API ごとの要求と応答

| 判定 API と明示モデル | POST 本文 | 真偽・選択・段階と応答 | 公式仕様・応答例 |
| --- | --- | --- | --- |
| OpenAI `gpt-6-luna` ／ `api.openai.com/v1/decisions` | `input` と、各要素に `name` を持つ `questions` 配列 | `predicate.probability`、`choice`（`choices`）、`score`（`levels`）。`answers` の件数・順序・名前、応答モデルを照合する。 | [OpenAPI](https://github.com/openai/openai-openapi/blob/d7c0e715ec6c6a06f9eb8d20cc3d5a0949a7096a/openapi.yaml)、[score の記録済み応答の検証](https://github.com/openai/openai-dotnet/blob/139c9216aa19c5b035e1e2b0d467a227991ac9ff/tests/Decisions/DecisionsTests.cs#L438) |
| Google `gemini-decision-1` ／ `generativelanguage.googleapis.com/v1beta/decisions` | `input` と、質問 ID をキーにした `questions` | `noul`、`choice`（`criteria` オブジェクト）、`score`（`criteria` 配列）。`answers` を質問 ID で照合する。公式スキーマに応答モデル欄がないため `null` と `RESPONSE_MODEL_NOT_REPORTED` を記録する。 | [SDK の POST 検証](https://github.com/googleapis/js-genai/blob/v3.7.0/test/unit/decisions_test.ts)、[公式 Cookbook の実例](https://github.com/google-gemini/cookbook/blob/b5cee0fc2e14d48da0d8a822bf857dc1b77606cc/quickstarts/Get_started_decisions.ipynb) |
| TypeSafe Jev ／ `api.typesafe.ai/v1/systemone` | `state` と、質問 ID をキーにした `questions` | `noul`、`choice`（`criteria` オブジェクト）、`score`（`criteria` 配列）。`answers` を質問 ID で照合し、応答モデルの一致を要求する。 | [TypeScript SDK の型](https://github.com/typesafe-ai/typesafe-sdk-js/blob/b844cd1aca12855a5d24a2df52a1401c86e7d37a/src/types.ts)、[OpenAPI 由来の型](https://github.com/typesafe-ai/typesafe-sdk-python/blob/023fdc925d740a6ab4a7a31488b75c90e6bd289e/src/typesafe_sdk/_schemas/models.py) |

Jev は呼び出し側から受け取る `GET /v1/models` 形式の一覧に明示 ID が1回だけ載る場合に選択できる。CLI の `mock-jev` と一覧は架空の試験データで、実在する利用可能な固定 ID は未確認。自動照会や `jev-latest` への切替は行わない。OpenAI の生成用 Luna は別エンドポイント・別会計である。

## 結果の読み方

- 質問 ID と型を照合し、真偽は yes の確率、選択は選択名と分布、段階は0始まりの序数の期待値とラベル別分布を保持する。`confidence` は提供元の値として別に記録する。共通のしきい値や社間の順位付けは導入していない。
- 送信前の不備は `NOT_DISPATCHED`。HTTPS の宛先を固定し、最大1回の非ストリーミング POST に期限とバイト上限を設ける。HTTP 4xx は `HTTP_REJECTED`、送信後の5xx・切断・期限切れ・読み取り不能は `OUTCOME_UNKNOWN` とする。読めた応答の型・モデル・分布・Usage に不整合があれば `INVALID_RESPONSE` とする。
- OpenAI の質問単位の拒否、Google の入力ブロックは `REFUSED` として保持する。Jev の照合済み SDK に質問単位の拒否型はなく、未定義の回答型は不採用となる。

## Usage と費用の読み方

2026-12-07 のスナップショットは、グローバル標準・短い非キャッシュのテキスト入力100万トークンあたり OpenAI と Google が各 $0.10、Jev が $0.042。3社とも出力単価は0。OpenAI の `cached_tokens` と `cache_write_tokens` は入力の内数。Google のキャッシュ数は未報告なら `null`、Jev の `output_tokens` は正の値もそのまま記録する。[OpenAI のキャッシュ仕様](https://developers.openai.com/api/docs/guides/prompt-caching)・[Google 料金](https://ai.google.dev/gemini-api/docs/pricing)・[TypeSafe 料金](https://typesafe.ai/pricing)

Usage の状態は `complete`、不足・未対応項目は `unavailable`、数値や内訳の不整合は `invalid`。予約額は質問を含む入力上限、確認額は正規化済み Usage からマイクロ米ドル単位で切り上げ計算する。本評価の見積上限は入力65,536トークン。これを超える場合や、キャッシュ・長文・地域料金などの適用額を確定できない場合は `unknown` を返す。これらは検証用の見積額であり、課金処理や残高更新は後工程となる。
