# MEM-3C 日本語テストコレクション v1.0.0

`dataset.json` は架空の46シナリオから作成した60件。dev40／heldout20を会話・事実のまとまりで分離する。検索結果を見てGoldを作る処理はない。原資料、必要事実、原文範囲、代替根拠、禁止断定、0／1／2の関連度は送信前に固定する。分類別件数と6シナリオ×3Summaryチェックポイントは `validateDataset` が検証する。

- Memory 12件：現在の承認、撤回案、否定、例外、単位・上限、担当と期限。
- Archive 12件：短い日本語名称と同じIDを持つ別案件、原文引用、発言者・日時。補助資料のgrade1も明示する。
- 日時6件：11月11日という質問に対し正解が11月9日にあるapprox／strictの組、誤指定日にも似た別発言、日本時間とUTCの日付境界。
- 訂正6件：Memoryのrevision2と撤回前Archive、訂正Archive。現在のMemoryと訂正Archiveを代替根拠群として事前定義する。
- 不足6件：情報欠落、未決定、同名班／IDの曖昧さ。Goldの必要事実を捏造せず、回答保留または確認質問を応答基準にする。
- Summary18件：風鈴・渚・藤波・小径をdev、山彦・花筏をheldoutにする。各30発言、初回・再利用・原文訂正後の3チェックポイント。必要事実を古い2／4／6番目の発言に置き、pinなし、直近8件には繰り返さない。約340日本語文字／発言で既存圧縮閾値を超える。実行時にも本当に圧縮されたSourceを照合し、fixtureの配置だけでSummary品質確認済みとはしない。

Sourceのoffsetは製品と同じ半開区間のUTF-16コード単位。日時は明示的なoffset付きISO 8601で保存し、評価基準タイムゾーンはAsia/Tokyo。`previousText` は訂正前の版、`scenario.correction` はSummaryの訂正チェックポイントで適用する変更。原資料本文にはGoldや採点ラベルを混ぜない。`@input` は生成受入時に保存される当該質問の論理IDであり、全ケースで実行前からgrade0と定義する。検索がこれを返してから関連度を決めることはない。

`dataset.ts` の `resolveGold` は、投入済みのSourceRef・revision・digest・原文を使ってすべてのGoldと関連度を解決する。欠落・版違い・digest違い・範囲違いは `evaluation_invalid`。結果の誤答数へ混ぜない。

`scoring-rules.json` は指標とannotationの契約を固定する。必要事実の `evidence` はgroup間がOR、group内SourceがAND。正しい検索結果、実際に供給された原文、通常履歴、派生Summaryを別々に評価する。意味判定は回答箇所とGold原文を記録し、キーワード一致やJSON形式合格だけではSUPPORTEDにしない。

`datasetHashes()` はdataset内容、case/scenario/split一覧、採点規則それぞれのSHA-256を返す。planと結果に版・ハッシュを保存する。heldoutを設定変更に利用した場合は利用履歴を残し、その版を未使用の最終評価とは呼ばない。`example-config.json` は説明用設定であり、CLIの未実装オプションを示すものではない。
