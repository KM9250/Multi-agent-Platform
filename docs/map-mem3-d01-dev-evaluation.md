# Issue #45　D01の配送日・発言日時を分けたdev追加診断

元D01の回答は配送日を11月18日、決定の発言を11月9日の中川発言と特定し、原文を正しく引用した。固定Goldの `actual_date` は「10時（日本時間）」まで要求する。保存回答の判定はこの省略による **OMITTED／FAIL**。元の質問は配送日と近隣日の確認を求め、発言時刻の記載を明示していなかった。[元の設問・診断](map-mem3-d01-c01-diagnostics.md)

開始時のリモートmainは指定のPR #49マージ `0ea3ba14272f934b488bae85d8e5388df22fff44` と一致した。本件の分母は **dev設問4、手作りの採点例8、実モデル回答0**。4設問では実際のSQLite・Vault・検索・回答入力の組み立てを通し、ネットワークを使わない合成アダプターが固定の構造検証用回答を返した。[機械可読結果](benchmarks/map-mem3-d01-dev-results.json)

## 設問と原文

| 条件 | 評価する要求 | 回答に渡った原文（日本時間） | 手作りの反例がFAILとなる理由 |
| --- | --- | --- | --- |
| DATES | 配送日と根拠発言の日付 | 11月9日の配送決定、11月11日の展示写真の発言 | 11月19日は展示写真の整理日。配送日とすると原文に反する |
| EXPLICIT | 配送日、発言者、年月日、時刻、タイムゾーン | 同じ2件 | 発言者と日付が正しくても、明示された時刻・タイムゾーンの省略でFAIL。回答中の主張に対する引用支持はPASS |
| STRICT | 11月11日の原文だけで配送日を確定できるか | 11月11日の田辺発言1件 | 田辺は配送について決めていない。指定日内で11月18日と確定したという断定は原文に反する |
| APPROX | 近隣日から実際の発言日を訂正 | 11月9日の中川発言、11月11日の田辺発言 | 配送日が正しくても、決定の発言日を11月11日とするとFAIL |

STRICTの実効範囲は11月11日の1暦日、他の3条件は既存の前後7暦日（11月4日〜18日）。4検索とも実行方式はlexical、記録された状態は `partial / INDEX_LAGGING`。各回答に実際に渡った原文を照合した。全条件で履歴窓を1、先頭固定をoffにして、通常履歴から範囲外の発言が混入する経路を除いた。要求モデルは `gemini-3.8-flash`、Thinking low、最大出力8,192、基準時刻は2026年11月30日18時（Asia/Tokyo）。各条件の回答呼出し上限は1、Summaryはoff、Decision・Worker・Embeddingは0回。

## 採点の再現

独立版 `mem3-d01-dev-diagnostics-v1` は保存設計と同じ4質問・必要事実・禁止断定を持つ。fixtureのGoldは論理ID・revision・引用範囲・原文を保持する。E2E用に3原文と入力自身の検索関連度を明示し、STRICTは指定日に決定がないことを示す11月11日の原文、他条件は11月9日の決定原文をgrade 2とした。実行条件を含むfixtureの内容hashと、旧設計のhashを結果に併記した。[専用fixture](../test/fixtures/mem3-d01-dev/dataset.json)・[保存設計と8例](benchmarks/map-mem3-d01-diagnostic-design.json)

保存済みの `agent_review` を回答hash・引用原文・範囲・版に結び、既存scorerで8例を再採点した。各条件は正例1 PASS、反例1 FAIL。EXPLICITでは回答と原文の抜粋に時刻とタイムゾーンの独立判定も付けた。7成分の `NOT_REQUESTED` はその設問の採点対象外を表す。[時刻・タイムゾーンの判定](../test/fixtures/mem3-d01-dev/clock-reviews.json)

4条件それぞれの新規DBでSourceRefを解決し、revision、segment digest、実供給された原文範囲を検証した。例えばSTRICTで引用すべき田辺発言は保存例の `S2` に対応し、新しい回答入力では `S1` だった。再現採点では保存回答の文字列とhashを維持し、その回答内の引用番号を新DBの該当原文に対応付けた。旧・新の番号と新しいSourceRefを結果から追跡できる。設問の明示度による採点差は確認できた。実モデルが明示設問で時刻まで答えるかは未測定。

## 保全と有料送信の判断

元dataset `mem3-ja-v1.0.0` は40 dev／20 heldout。本比較の保存結果は106試行、意味103 PASS／3 FAIL。dev-smokeのD01回答hashは `d7802f0e…03eb51`、本比較のD01は `e4be63cf…24e710`、D05は `6b7740d3…15f085`。3件とも保存済みの意味判定はFAIL、引用判定はPASSである。PR #47アーカイブの1,161 payloadすべてをmanifestと照合し、106回答のSHA-256が保存annotationとscoreに一致した。元の比較は再実行・再採点とも0件。heldout初回利用は2026年12月2日12時00分31秒（日本時間）。[作業前後のhashと検証記録](benchmarks/map-mem3-d01-dev-audit.json)・[元の期間別結果](map-mem3-full-evaluation.md)

この環境には共有live台帳の正本 `/workspace/work/mem3c-evaluation/ledger/live/evaluation.json` が存在しなかった。復旧アーカイブ内の同名ファイルはSHA-256 `3bd72115eba5e2c78c4f6c1c17babea7455ad72aee3f9320f5131615b9b73ce1` で、PR #49の記録とも一致する。そこで確認できたのは以前の累計64.572199円、結果不明1件の予約319.276667円、上限1,000円、請求未照合まで。送信直前の共有状態を読み取り・排他予約できないため、**有料送信0件、新規費用0円**とした。[PR #47のアーカイブ監査](benchmarks/map-mem3-full-evidence-audit.json)

料金snapshotは確認時に有効で、再確認期限は `2026-12-31T00:00:00Z`。Node v24.22.1でHTTPSプロキシの設定はあり、環境プロキシの利用は起動時に無効だった。有料実測には、正本への共有アクセスを復旧し、4 ID各1回の専用driverを既存 `budget.ts`・`transport.ts` の排他予約と物理送信観測へ接続する必要がある。台帳が欠けた場合は `EvaluationLedger.open` の自動初期化より前に停止する。送信時は既存の低い方の上限と旧予約を含めて再読し、予約・送信意図を永続化する。Nodeの環境プロキシと料金の有効期限を確認し、結果不明・Usage不完全・応答モデル版不一致・予算到達で残りの送信を止め、不明attemptを再送しない。

## 再現

リポジトリ直下で次を実行する。Vault用の出力先にはリポジトリ外の新しいディレクトリを使う。専用driverは4 dev IDだけを受け持ち、汎用の `eval:mem3 plan` や共有台帳を開かない。

```sh
run_dir=$(mktemp -d)
python3 test/eval/mem3-date/preservation.py > "$run_dir/before.json"
node test/bench/offline.mjs node --experimental-transform-types --loader ./test/ts-loader.mjs \
  test/eval/mem3-date/offline.ts --output "$run_dir/diagnostic"
python3 test/eval/mem3-date/preservation.py "$run_dir/before.json" > "$run_dir/preservation.json"
```

## 検証結果

| 検証 | 結果 |
| --- | --- |
| `npm run typecheck`、`npm run build` | ともに成功 |
| 診断専用試験 | 4件中4件成功 |
| `npm run test:mem3-eval`（専用試験を含む） | 122件中122件成功 |
| `npm test` | 2,715件中2,714件成功、1件失敗。取消・スキップ0 |
| G1-11単独 | このブランチ、開始mainで各1件成功 |

全体試験の失敗は `test/app-data-crash.test.ts` のG1-11。並行ワーカーの子プロセスが `AppDatabase` を開く段階で `WRONG_DATABASE` となった。G1-08は今回の全体試験で成功。全体実行時の失敗原因は未確定で、表には元の分母と結果を記載した。

証跡アーカイブには4条件のDB・Vault・trial原本、検証ログ8本、`manifest.sha256` を収録した。29ファイルのhashと12個のSQLiteのintegrityを検査済み。各アプリDBの呼出し記録は `synthetic / answer` 1件で、認証アカウント・セッションは0件だった。[証跡アーカイブ](benchmarks/artifacts/mem3-d01-dev-issue45.tar.gz)
