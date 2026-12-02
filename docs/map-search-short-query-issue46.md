# Issue #46：独立した2漢字語の字句検索

2026年12月2日（日本時間）。基準mainはPR #47マージ後の `b91d3c4f57dddd9af5fbd750124c2685dc1bbd56`。作業ブランチは `codex/mem3-archive-short-query`。Issue #45・#48の実装は含めない。

長い質問「菖蒲について…」から「菖蒲」を抽出できず、索引済みの訂正原文「菖蒲の記録…」が候補に入らない問題を修正した。保存C01の停止済み環境をコピーしたAI検索で、正解Sourceが候補外から2位へ復帰し、原文検証後のRecall@5は0/1から1/1、nDCG@10は0.173765から0.659002になった。

これは新しいオフラインdev診断である。PR #47の106試行、60ケースのdataset・Gold・annotation・保存回答・採点結果は更新していない。既利用heldout32試行を再使用していない。実Provider呼出し0件、API費用0円、新規の不明送信・共有live予約0円。今回の結果から回答・引用・Summaryの実モデル品質改善までは主張しない。

## 変更と採用理由

製品側の差分は `server/search/lexical.ts` に限定する。

- NFKC後の文字列から、長さがちょうど2 Unicodeコードポイントの**連続Han列全体**を取り出す。長い漢字語の内部2-gramや全2-gramは列挙しない。
- 重複は除き、最初に現れる順で最大4件を追加する。既存whole語・32件のtrigram標本・512コードポイント上限は維持する。
- 既存 `short_terms` の1／2ポイントpostingを使用する。DDL・索引表現・再構築条件は変更しない。
- 追加語は既存whole語と同じ+2、probeとして従来と同じ+0.125で評価する。既にwholeにある語へ+2を重複加算しない。phrase・trigram・ID重みは変更しない。
- query版は `trigram-bounded-han2-v1`。索引版 `trigram-shortpostings-id-v1`、normalizer `nfkc-lower-whitespace-v1`、backend contractは維持する。

最初の候補追加のみの差分は `61f04bb`。最大8件の候補追加でC01は2位になったが、140件のノイズがあると72位となり、Top5条件を満たさなかった。独立語の限定的スコア調整を `f779efa` に分けて追加したところ2位へ復帰した。

ノイズ1万件では候補が増える分、CPUと時間が増えた。追加範囲を最大4件に縮め、wholeとの重複判定をquery解析時に一度だけ行う変更を `f142e60` で加えた。C01に追加される語は「菖蒲・現行・決定・撤回」。4件化そのものによる速度改善は今回の標本では確認できず、無関係な短語への拡張を制限するために採用する。全候補上限100、生成時limit 5、診断limit 10、SQLのパラメータ化、権限・原文検証は維持する。

解析器と `contentScore` はMemory検索・Context excerptでも共有するため、Archive以外にも同じ語解析が適用される。専用reranker、Dense、LLMルーター、設定UIは追加していない。Memory／Context／Summaryのオフライン回帰で共有経路を確認する。

## 固定入力による結果

[機械可読集計](benchmarks/map-search-short-query-dev-v1.json) に全文query、入力hash、旧／新候補、Top10、score、coverage、verification、時刻・実行commit・コードhashを保存した。最終fixtureは `issue46-short-query-dev-v2`。旧コードと新コードへ同じfixture hashを使用した。v1からは既存の無関係Sourceのgrade 0を全件明示し、未判定Sourceを拒否するようにした。原文・質問・SourceRef・判定値は変更せず、全10ケースの品質指標がv1と一致することを再照合した。順位採点前にSourceRefの識別情報・revision・digest・原文範囲も検証する。fixtureのcase digestには事前の関連度判定も含むが、検索関数へ渡すのは原資料と検索条件だけである。

| devケース／query概要 | 旧→新：正解候補／rank | Recall@5 旧→新 | nDCG@10 旧→新 | coverage／原文検証除外 | 不要候補数 旧→新 |
| --- | --- | --- | --- | --- | --- |
| 保存C01：菖蒲について古い会議記録とMemoryが違います… | 無→有／対象外→2 | 0/1→1/1 | 0.173765→0.659002 | ready／0→0 | 2→2 |
| 同文面の独立C01-dev | 無→有／対象外→2 | 0/1→1/1 | 0.173765→0.659002 | 固定索引ready／合成predicate | 2→2 |
| C01＋140件の一般語・同名別案件 | 無→有／対象外→2 | 0/1→1/1 | 0→0.521296 | 同上 | 72→98 |
| 桔梗／牡丹／芙蓉「について教えてください」各1件 | 無→有／対象外→1 | 各0/1→1/1 | 各0→1 | 同上 | 各0→0 |
| 山茶花「について教えてください」（新規dev文面） | 有→有／1→1 | 1/1→1/1 | 1→1 | 同上 | 0→0 |
| 設計ＤＢ・ＰＲ３９・🙂混在 | 有→有／1→1 | 1/1→1/1 | 1→1 | 同上 | 0→0 |
| 1漢字「猫」／exact ID 各1件 | 有→有／1→1 | 各1/1→1/1 | 各1→1 | 同上 | 各0→0 |
| 菖蒲を先頭に含む約500ポイント質問 | 無→有／対象外→1 | 0/1→1/1 | 0→1 | 同上 | 0→0 |

不要候補は事前に定めた関連度0のSource数で、検索結果をGoldとして追認していない。合成backend比較のeligible predicateは全許可であり、これを実際の原文検証と呼ばない。両backendの同一入力・AI相当のscope-local順位は全10ケースで一致した。実AI検証は保存C01と新しいDBの自動試験で別に実施した。

保存C01のTop5は4件。1位は入力質問自身（全文／phrase一致）、2位は訂正原文（菖蒲・決定・撤回の3語一致、score 6.375）、3位は旧18人の原文、4位は菖蒲展示チームの別案件（後2件ともscore 4.375）だった。SourceRefを原文へ解決して引用範囲を照合した。通常履歴との重複除外や、その後の回答生成をここでは測定していない。

140件ノイズでは正解の2位を維持するが、一般語「現行の決定…」が旧Archiveより上に残り、補助根拠の旧ArchiveがTop10から落ちる。そのためnDCGは0.521296に留まる。同名別案件を意味で区別する仕組みではなく、「候補復帰＝意味品質が全面的に解決」と扱わない。

## AI権限・原文・索引同期

保存C01は停止・checkpoint済みのDB／Vaultを新しい出力先へコピーした。元のDBを開いてcheckpointせず、WAL／journalが空であることを確認する。clone内のVault登録先だけをcloneへ変更し、同じactor、Room、consumer Persona、入力revision、seq上限4から診断Run・正規AI binding・answer holdを作る。生成・Embeddingを送信せず、Runを終了しholdを解放、workerを終了する。binding署名は出力しない。

保存された元の通常検索は `partial / INDEX_LAGGING`、元の診断検索は `ready` のままである。今回コピーした最終snapshotは更新待機前からreadyであり、旧解析ではそこで正解が候補外、新解析ではそこで既に2位になる。await更新後も同じ結果となった。active generation `6cf6ad7c-4aac-4159-968e-54416314f0a6` をそのまま使用でき、query-only変更で再構築を要求しない。

新規自動試験では「訂正原文を索引済み、入力質問は未反映」という状態を意図的に作り、最初の通常Top5が `partial / INDEX_LAGGING`、更新をawaitした後のTop5／Top10が `ready` になることを確認する。両状態で同じ正解Sourceのrevision・digest・原文範囲を検証する。

| 検証 | 証跡 |
| --- | --- |
| 2漢字の一般化、NFKC、英字・ID・絵文字、補助漢字面、重複、上限、513拒否、SQL記号 | `test/search-short-query.test.ts` |
| 100件超のノイズでもTop5に正解、5／10枠、上限100、SQLite／Reference | 同上、両benchmarkの全Source／順位比較 |
| date strict／approx、history、persona、scope、eligibleをK前に適用 | 同上。approxの前後7日の既存契約を使用 |
| 正規AI binding、hold、原文引用、lagging／ready、0 Provider／0 search operations | `test/search-short-query-ai.test.ts` |
| 別Room、他Personaを含むprivate 110件、古いrevision、未来seq、削除、digest偽造、ACL剥奪 | 同上。両backend＋実Source resolve |
| Atomic generation切替、cursor、page rollback、途中ACL変更、Memory原文変更 | 既存 `search-index`／`search-backend`／`search-room`／`search-sources`／`search-freshness-*` 回帰 |

公開された他Personaの発言まで一律に除外する変更ではない。既存AI契約に従って非公開scopeとconsumer条件を検証する。検索以外の権限判定・pin・Summary再利用・F-01/F-02を緩めていない。

## 性能と限界

Cloud Linux 6.18.64、Intel Xeon Platinum 8573C、論理CPU 5、Node 24.19.0、SQLite 3.53.3。並行度1、warm各30標本。first queryは別欄に記録し、OSページキャッシュを消したcold測定とは呼ばない。実APIの遅延や対象機器の安定したp95を示すものでもない。

| 対象 | 旧p50／p95 ms | 新p50／p95 ms | 候補・検証等 |
| --- | ---: | ---: | --- |
| 保存C01・実AI worker＋原文検証 | 526／633 | 521／628 | 原文検証3→4、除外各0。検索E2E、生成なし |
| 独立C01 backend（最終dev-v2） | 1.72／10.78 | 1.60／3.37 | 一致Source 3→4 |
| C01＋140件ノイズ backend（同） | 3.26／5.84 | 3.62／6.25 | 一致Source 73→144、正解対象外→2位 |
| C01＋1万件ノイズ backend（同） | 41.29／63.49 | 67.73／113.02 | 一致Source 5,003→10,004、返却候補100→100、正解対象外→2位 |
| 10万Message・mixed検索 | 352.42／470.12 | 359.09／480.08 | 既存ベンチマーク |
| 同・strict | 18.98／22.83 | 18.11／20.68 | 同上 |
| 同・approx | 331.88／355.12 | 315.89／327.49 | 同上 |
| 同・exact ID | 0.25／1.25 | 0.25／1.69 | 同上 |

1万件ノイズの31検索（first＋warm）CPU user／systemは旧1,261.43／125.19ms、新2,139.54／224.98ms。不要候補数は100→99だが、順位付け前の一致Sourceは倍増する。最大4語に縮小してもこのケースの一致件数は変わらず、追加検索の費用が残る。100候補上限はSQLが順位計算する行数の上限ではない。高頻度語・同名案件が非常に多い実データでのCPU増加は残る制約として明示する。

この合成backend比較のSQLite eligible predicate呼出しは1検索あたり5,104→10,105回、Referenceは双方10,004回。原文を読む処理ではないため、上表の実AI検索の原文検証件数3→4とは区別する。途中版のraw `eligibleChecksPerQuery` は両backendの呼出しを混ぜた平均だったため採用せず、最終harnessで分離して再測定した。品質・順位・実AIの `verification.checked` には影響していない。

保存C01のparent CPUは旧user 1,502.93／system 300.98ms、新1,450.51／293.61ms（30検索合計）。別processのquery-worker CPUを含まないため、backendのCPUと合算してE2E CPUと呼ばない。

10万Messageは履歴5,000を加えた105,000 segments、26.77 UTF-16 units平均、総2,811,360 units。長さは最小7・中央値28・p95 28・最大28で、短い合成会話という性質を維持する。derived DBは双方260,468,736 bytes、新しいbackend診断の検索によるファイル増分は0。10万件の旧版最大RSS256,126,976 bytes、新版261,496,832 bytes。既存の1秒目安に対して、この機器のmixed p95は約480msだった。性能改善を結論せず、対象機器と実データの確認を残す。

最初の最大8語案、候補追加だけの案も大きな証跡へ保存している。採用した4語は先頭優先なので、有効な短名が5番目以降なら追加しない。形態素解析でも自動的な同名案件の解決でもない。既存の1漢字検索、3漢字「山茶花」、ID経路は維持した。

## 再現と証跡

有料呼出しなしで実行する。以下のラッパーは子processからKEY／TOKEN／SECRET／PASSWORD／CREDENTIALを含む環境変数を除去し、global fetch・http／httpsの外部宛先を拒否する。localhostのテストサーバーだけを許可する。Provider設定や共有live ledgerを開くCLIは使わない。

```sh
node test/bench/offline.mjs npm run typecheck
node test/bench/offline.mjs npm run build
node test/bench/offline.mjs npm run test:search
node test/bench/offline.mjs npm run test:memory
node test/bench/offline.mjs npm run test:mem3-eval
node test/bench/offline.mjs npm test

node test/bench/offline.mjs node --experimental-transform-types --loader ./test/ts-loader.mjs \
  test/bench/search-short-query.bench.ts bounded4 work/short-query/new.json
SHORT_QUERY_NOISE=10000 node test/bench/offline.mjs node --experimental-transform-types --loader ./test/ts-loader.mjs \
  test/bench/search-short-query.bench.ts bounded4-10k work/short-query/new-10k.json
node test/bench/offline.mjs npm run bench:search

node test/bench/offline.mjs node --experimental-transform-types --loader ./test/ts-loader.mjs \
  test/bench/search-short-query-c01.bench.ts \
  /path/to/stopped/pr44-dev-smoke-20261202-proxy-recovery-01 \
  /path/to/new/issue46-c01-dev bounded4
```

旧版比較には基準mainの別worktreeへ同じdev fixtureとbenchmarkプログラムだけをコピーし、同じNodeと依存関係で実行する。元C01 snapshotがない環境でも、自己完結した新規fixtureの自動試験・benchmarkは実行できる。既存出力への上書きはbenchmarkが拒否する。

計測に影響する最終製品コードは `f142e60861a36cde9976bc92b125975057075d63`、最終診断harnessは `5f1c700dd7eae78e6913b2bda59ed521d4d07036`。各実行の実commitと `lexical.ts` hashをraw JSONに残した。既存100kプログラムのstdout、全Top5／Top10、専用Runとholdを含む診断DB、途中案、検証ログは `/workspace/work/mem3-issue46/` に保存する。初期の閉じたderived DBを同じ出力先へ移した対応表も保持する。Gitには小集計と再現コードを含める。集計の数値を確認するだけなら保存JSONを読むことで再検索も外部通信も不要。

元campaign、dataset、旧benchmarks、共有live ledgerの1,100ファイルを開始時hashと照合し、不変を確認した。manifestは `work/issue46/preserved-before.json`、検証結果は専用証跡と小集計に保存する。live ledger hashは `3bd72115eba5e2c78c4f6c1c17babea7455ad72aee3f9320f5131615b9b73ce1` のまま。旧不明送信の予約を解放・再送・リセットしていない。

大きい証跡は `/workspace/work/mem3-issue46-evidence.tar.gz`（26,142,540 bytes）にまとめ、Gitには追加しない。SHA-256は `96662906eee797d3b9f50bdb72b9390d176484b5d24a7444529729cad4aa1d4d`。内部の `evidence-manifest.json` に226ファイルのサイズとhashを保存し、各段階の解析器・harnessの実物も保持した。APIキー、認証ヘッダー、課金アカウント情報は収録していない。

## 検証結果

| 操作 | 成功 | 失敗 | skip | 結果 |
| --- | ---: | ---: | ---: | --- |
| `npm run typecheck` | — | — | — | 成功。harness最終更新後も成功 |
| `npm run build` | — | — | — | 成功 |
| `npm run test:search` | 62 | 0 | 0 | 成功 |
| `npm run test:memory` | 111 | 0 | 0 | 成功 |
| `npm run test:mem3-eval` | 118 | 0 | 0 | 成功 |
| `npm test` | 2,710 | 1 | 0 | **全体成功とはしない**。計2,711件、955.42秒 |
| 新規7試験・最終fixture後の再確認 | 7 | 0 | 0 | 成功 |
| PR35期限テスト単独・基準main | 1 | 0 | 0 | 成功 |
| 同・本ブランチ | 1 | 0 | 0 | 成功 |

全体回帰の唯一の失敗は、変更していない `test/coordination-pr35-audit-regressions.test.ts:197` の `checked === true`。50ms期限の最終permission checkに到達したことを要求する試験で、フラグがfalseとなり、意図した200ms同期ブロックの区間へ到達していない。Provider件数等の後続assertionはその実行では評価されていない。基準mainと本ブランチの単独実行は双方成功した。負荷／時刻依存の疑いはあるが、原因を確定済みとはしない。検索変更に合わせて期限やassertionを緩めず、全体失敗ログ・分母を保持する。

G1-08は今回の全体回帰で成功した。PR35の失敗をG1-08と同一の失敗として付け替えず、Issue #48の修正もこのPRには追加しない。既存Context／Summary、F-01・F-02、索引のatomic切替などは全体回帰に含まれ、上記以外の失敗はなかった。全体回帰開始後の追加変更は診断harnessの観測項目・明示gradeのみで、製品コード／検索query／原文は不変。最終型チェックと影響する7試験を再実行した。
