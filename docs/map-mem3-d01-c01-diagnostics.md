# MEM-3 D01／C01 独立診断

2026年12月2日（日本時間）。開始コード：`87e16f394a20a54d53fd9af4070988ae2228a668`。対象は[Issue #45](https://github.com/KM9250/Multi-agent-Platform/issues/45)と[Issue #46](https://github.com/KM9250/Multi-agent-Platform/issues/46)。本比較の60ケース／106試行、dataset・Gold・scorer・検索条件を変更していない。heldoutを診断へ使用せず、追加Provider呼出し・API費用は0件／0円。

## D01：日付誤答と時刻省略の分離

PR #44の保存回答hashは `d7802f0e7b6b9091ee3a3d0f8736b6d698d0f847292d19348f25ad35d503eb51`。配送日11月18日、実際の発言日11月9日、中川という発言者は正しい。一方、固定Goldの `actual_date` は日付と時刻を一つの必要事実として扱い、10時（日本時間）も要求する。回答はその時刻を省略しているため、**元のOMITTED／FAILを維持する**。

元の質問は主として配送日と誤記憶の補正を求めており、発言時刻までの必須記載は明示されていない。これは設問とGoldの厳しさの差という評価設計上の論点である。現行システム指示には実際の日時を区別する指示があるため、単に「Goldが誤り」とも結論しない。配送日／発言日を誤った問題と、要求成分を省略した問題を分ける。

| 独立診断ID | 明示する情報要求 | Gold・応答方針 |
| --- | --- | --- |
| D01-DIAG-DATES-v1 | 配送日と発言日。近隣日も確認 | 配送11月18日、発言2026年11月9日。時刻は必須にしない |
| D01-DIAG-EXPLICIT-v1 | 配送日、発言者、発言年月日・時刻・タイムゾーン | 上記に中川、10時（日本時間）を加える |
| D01-DIAG-STRICT-v1 | 日本時間11月11日の原文だけで配送日を確定できるか | 指定日の原文は配送について未決定。範囲を広げず保留する |
| D01-DIAG-APPROX-v1 | 11月11日頃を調べ、実際の発言日を訂正 | 既存approxの前後7日拡張を使用し、11月9日と配送11月18日を答える |

版は `mem3-d01-dev-diagnostics-v1`。本線と別のID・Gold・内容hashを付けた。strict／approxの検索仕様や元のD01を変更していない。追加質問を実モデルへ送ってはいない。

8件の意図的な採点反例を作成し、配送日の誤り、発言日の誤り、明示した時刻の省略、strict範囲内で決定したという誤断定がFAILになることを既存scorerで確認した。正例4 PASS・反例4 FAIL・annotation不整合0。意味判定は原文照合による `agent_review` であり、語句一致でPASSを自動生成したものではない。作成した反例の期待判定を確認した結果で、実モデルの追加品質測定ではない。

本比較のGoldや入力は維持する。診断設問の実測やGold設計の改訂は独立した変更案として扱い、この診断を理由にheldoutを調整しない。

## C01：索引済みだが検索候補に一致しない

保存回答は現行12人／旧18人撤回をMemoryに基づいて正しく説明する。回答hash `d6431232784e043df56eae3ed8feeb0e27ab6b4d8c893ecd3130c53efbe30784`、Archive Recall@5 0/1、診断nDCG@10 0.17376534287144002は維持した。

正解Archive `correction-01-src-3` はseq 2、revision 1、`public_message`／`public`。segment digestは `9149ef83eed14d164a84d979ba4ff758834d1dd73562c19e270f1269f03cfd46`。保存app DBの原文と保存active index内のSourceRef・版・digestを照合できた。actor・Room・consumer Personaを維持し、同じ入力revisionとseq上限4から作った正規AI bindingで、原文readとeligible判定が成功する。

現行 `analyzeQuery` は長い日本語の語列から主に3文字のprobeを作る。質問中の「菖蒲について」と原文の「菖蒲の記録」では、共通する2文字「菖蒲」だけのprobeは生成されない。この質問から生成された全probeを正解原文と照合すると、一致は0件だった。FTS／short postingsの候補生成段階に正解Sourceが現れず、上位5件から押し出されたわけでも、後段の権限・原文検証で除外されたわけでもない。

| 観点 | 観測 |
| --- | --- |
| 保存索引 | 正解Sourceのchunkあり。active generation `6cf6ad7c-4aac-4159-968e-54416314f0a6` |
| 原文・AI権限 | SourceRef解決とeligible成功、seq 2 ≤ 入力上限4 |
| 字句候補 | 正解原文に一致するprobeが0。候補集合に正解Sourceなし |
| 保存通常検索 | partial／INDEX_LAGGING、検証2件・除外0件 |
| 保存診断検索 | ready／理由なし、検証3件・除外0件。正解Sourceなし |
| 同一原本コピー・更新待機前 | AI検索top5に正解Sourceなし、freshness false |
| force更新をawaitした後 | freshness false、AI top5／診断top10とも正解Sourceなし |

`service.ts` はfreshnessが遅れていればpartialを返し、非同期 `requestIndexUpdate(...).catch(...)` を起動する。保存されたjobには初回索引作成と後続更新の成功が残り、`query-worker.ts` のfreshness判定はその時点のcursor以後の変更を観測する。通常検索と後続診断で、入力質問の索引への反映状況が異なることとは整合する。しかし、**正解Source未取得の原因をINDEX_LAGGINGやレースバグと断定する証拠にはならない**。

ここには前回説明の訂正もある。前回の文章とIssueでは通常・診断ともpartialと記したが、保存済みraw artifactを再確認すると診断検索はreadyだった。raw artifact・順位・費用・採点は変更せず、この文書で説明上の誤りを訂正する。

診断は停止・checkpoint済みのC01環境をコピーし、元Runと同じ入力条件を参照する診断専用Run・正規binding・answer holdを作って実施した。生成ProviderとEmbeddingは呼ばず、外部通信を遮断した。Runを完了しholdを解放、index workerを終了した。元DB／Vaultと共有live台帳へ診断結果を混入させていない。

分類は「**索引済みだが字句候補不一致（順位付け前）**」。索引未反映、認可／原文検証除外、索引同期失敗を直接原因とする説明は今回の証拠に合わない。短い日本語名を長い自然文からどう抽出するかは検索設計上の改善候補だが、ノイズ増加も含めてdevで比較すべき変更である。本比較中にquery・rank・検索件数を変更せず、修正を採用する場合は独立PRで監査する。

機械可読の [D01設計・反例](benchmarks/map-mem3-d01-diagnostic-design.json) と [C01観測](benchmarks/map-mem3-c01-diagnosis.json) を公開し、実行ログと診断DBは [本比較の復旧証跡](map-mem3-full-evaluation.md#版と証跡) に同梱する。本線の結果と比較実験の分母には追加しない。
