# MEM-3B 検証記録

基準main: `f39086e2e4b189e3a503e886c51f526c76d61c1c`。着手時の最新mainと一致し、差分なし。実装完了HEADは `ad3a765d1aac80f24b855dfdce4a4283207eb677`。削除境界の試験と旧試験のSchema期待値・運用説明を加えた検証HEADは `64e17d0bee01de552cf586ed1d0b855e2c0d62a2`。両HEADの本番実装は同一。検証記録・計測JSONを加えた提出HEADはPR本文と最終報告に記録する。

## 試験条件

2026-11-30、Linux、Node.js v24.19.0、npm 11.9.0、SQLite 3.53.3、Chromium 151.0.7922.173。`npm ci` でlockfileの依存を導入した。合成Provider、一時DB／Vault、認証付きloopback HTTP、Playwrightを使用する。実Providerへの有料呼出しは0件。合成Usageと合成料金は、実モデルのtokenizer・意味的品質・実料金の検証ではない。

## 受入条件

| ID | 境界 | 主な試験 |
| --- | --- | --- |
| B-01 | off・閾値未満でSummary Call 0 | `summary-acceptance.test.ts` |
| B-02 | historyWindow・pin・seq・再生成除外 | `summary-context.test.ts`、既存generation／PR41回帰 |
| B-03 | 現在入力・直近・pin・添付・private保護 | `summary-context.test.ts`、`summary-boundaries.test.ts`、`summary-acceptance.test.ts` |
| B-04 | 同じ固定Source集合を再利用 | `summary-acceptance.test.ts`、`bench:summary` |
| B-05 | 履歴窓から部分的に外れたブロック不採用 | `summary-boundaries.test.ts`。窓外を復活させず、残存原文を供給 |
| B-06 | 圧縮前超過／圧縮後収容 | `summary-boundaries.test.ts`。入力上限12,000でoff失敗／auto成功 |
| B-07 | decision・固定Worker・answerの共通計画 | `summary-boundaries.test.ts`。3用途のSummary参照を完全一致で照合 |
| B-08 | Summary祖先でもArchive原文引用 | `summary-acceptance.test.ts`、既存引用行・文／UTF-16回帰 |
| B-09 | 原文訂正・削除・現在権限・固定後変更 | `summary-context.test.ts`、`summary-boundaries.test.ts`、`summary-lineage.test.ts` |
| B-10 | Summaryが必須Call予算を消費しない | `summary-generation-budget.test.ts`、`summary-acceptance.test.ts` |
| B-11 | Summary→回答→後日のMemory由来 | `summary-lineage.test.ts`。本文が引用しない入力も依存に残す |
| B-12 | 新旧Backup・復元後送信禁止 | `summary-backup.test.ts`、`summary-crash.test.ts`、旧Backup回帰 |

試験ファイルは `test/` 配下。異なる回答モデルの再利用、生成モデル変更後の不採用ブロック再検討、256件超の旧Summaryが現在の再利用を妨げないことも `summary-context.test.ts` で確認する。

偽Source alias、偽項目種別、余分なRole／Toolフィールド、過剰なJSON深さを拒否する。本文内の偽System instructionはuser側の資料に留まり、system instructionやTool実行へ昇格しない。別Personaへの現在のProvider許可を撤回すると、既存Summaryのcompile／prepareも拒否する。

Summary原文をanswer Intent前または応答後に訂正すると `CONTEXT_CHANGED`、公開回答0件となる。受領済みSummaryとanswerのUsageは保持し、同じRunを実行しても再送しない。取消・送信期限超過ではSummary以後のanswerを開始しない。PARTIAL／UNKNOWN Usageは既存の `USAGE_INCOMPLETE` で後続送信を止め、実費NULLと保守的予約を保持する。

## 旧データ・Manifest・Backup互換

`summary-schema.test.ts` は実リリースSHAからSchema 7実装を展開し、保存済みCall／Receipt付きDBを作る。migration 8のCOMMIT前例外で旧catalogue・Call・Receiptが保持され、正規移行後も旧行の全列、既存FK参照SQL、INDEX、Triggerが変わらないことを照合する。`foreign_key_check` と用途CHECK、新Summary一意制約、再起動後のmigration適用回数1も検査する。

旧DATA-1／CONTEXT:1は既存reader契約を保ち、CONTEXT:2のSummary祖先をraw入力へ混ぜるManifest、未知版、Digest不一致、private Source、重複ブロックを拒否する。

`summary-backup.test.ts` は使用済み・失効済みSummary本文、producer Receipt、利用対応、永続proof進捗を復元し、未完了外部送信を再実行しない。Source／利用対応／不採用Receiptの欠落はBackup時に拒否し、復元後のproof改変はresume時に拒否する。実Schema 7 Backupと停止中の `MAP-MEM-3:RESTORE:7` を新実装で読み継ぎ、Backup DB bytes、旧Report、旧Call全列が不変であることを確認した。旧Schema 1〜6と旧Memory Backupは既存の移行・互換回帰で確認する。

## Crash・Storage・Browser

`summary-crash.test.ts` はIntent COMMIT前後、送信直後、応答受領後、結果COMMIT前後の6境界を実プロセスSIGKILLで停止する。復旧後のProvider再送0、原文不変、結果保存の原子性、NULL-message Receiptを検査する。`app-data-crash.test.ts` はmigration 8のCOMMIT直前／直後を加えた既存29件を維持する。

`summary-storage.test.ts` は別SQLite接続の `BEGIN IMMEDIATE` による実BUSYと、`max_page_count` による実FULLを発生させる。予約前BUSYでは送信0。応答後FULLではSummary／Receiptを部分保存せず、実費不明と予約を保持する。診断書込みさえできない場合の残存Intentは、容量回復後に `OUTCOME_UNKNOWN` とし、自動再送しない。

Summary BrowserはRoom／Personaの設定保存、新規・再利用、producer Usage、版付き原文、reload、遅延応答中のRoom切替・Logoutを確認する。403の原文読取失敗でも既存の原文表示を破棄し、localStorage／sessionStorage／IndexedDBと外部Provider送信が空であることを検査する。合成Provider呼出し3件、実Provider0件。

## 実行結果

| コマンド | 成功 / 失敗 / skip | 時間・備考 |
| --- | --- | --- |
| `npm run typecheck` | 終了コード0、skipなし | 検証HEADの最終実行 |
| `npm run build` | 終了コード0、skipなし | 3.38秒。検証HEADの最終実行 |
| `npm test` | 2,504 / 0 / 0 | 586.559秒。検証HEAD `64e17d0` の全体回帰 |
| `npm run test:summary` | 69 / 0 / 0 | 26.035秒。削除境界を含む最終専用回帰 |
| `node --experimental-transform-types --loader ./test/ts-loader.mjs --test test/summary-crash.test.ts test/app-data-crash.test.ts` | 35 / 0 / 0 | 実SIGKILL。上の専用回帰と一部重複 |
| `npm run test:context-browser` | 終了コード0、skipなし | 合成Provider 2件、実Provider 0件 |
| `npm run test:app-data-browser` | 終了コード0、skipなし | 合成Provider 3件、実Provider 0件 |
| `npm run test:memory-browser` | 終了コード0、skipなし | 合成Provider 1件、実Provider 0件 |
| `npm run test:search-browser` | 終了コード0、skipなし | Provider 0件 |
| `npm run test:summary-browser` | 終了コード0、skipなし | 合成Provider 3件、実Provider 0件 |
| `npm run test:macp` | 9 / 0 / 0 | 1,395 ms。既存MACP `e88937d` checkout |
| `npm run test:notification-macp` | 8 / 0 / 0 | 4,740 ms。同じMACP checkout |
| `git diff --check` | 終了コード0 | 実装・試験・検証記録の空白検査 |

Browserの5入口はそれぞれ1統合スクリプトとして成功し、内部assert数を独立したテスト件数とは数えない。型検査・buildも同様である。最終ログは `work/mem3b/npm-test-final.log`、`typecheck-final.log`、`build-final.log`、`*-browser-final.log`、`summary-final-69.log`。上の対象スイートは全体試験とも重複するため、件数を単純に合計しない。最終全体試験のcancel／todoも0件で、必須コマンドの未実行やskipはない。

MACPは `MACP_PYTHON=work/macp-venv/bin/python`、Python 3.12.14、FastAPI 0.165.0、uvicorn 0.55.0 を使用。環境未設定の初回は失敗し、設定後に成功した。ログは `work/mem3b/macp.log`、`work/mem3b/notification-macp.log`。

初回の全体 `npm test` は2,496件中2,495成功・1失敗・0skip、627.560秒だった。失敗は `search-migration.test.ts` がApp Schema 8の新Feature contract追加をまだ旧3件の完全一致で比較していた箇所だけである。期待値を正確な4件へ更新し、対象の3件を3.513秒で成功させた。本番コードと検証制約は変更していない。その後、検証HEADで全体試験を再実行し、上表の2,504件をすべて成功させた。専用69件には、初回全体試験の起動後に追加した8件の境界試験も含む。

## 生成・再利用・失効・費用の計測

全体試験とBrowserが停止した状態で、以下を順次実行した。本番実装は `ad3a765`、Node.js v24.19.0。単一環境の各1試行であり、対象機器の性能保証や統計的な品質比較ではない。

```bash
npm run bench:summary -- 30 1050
npm run bench:summary-lineage -- 120 6
```

最初の測定は30件の公開履歴に各1,050文字の本文と短い識別prefixを付け、新規生成、次ターンの再利用、原文訂正後の次Runを測定する。再利用の次ブロック候補が閾値未満になる条件を固定している。入力推定はUTF-8 bytes/3、metadataとsystem instructionを含む。

| 段階 | Run処理時間 | 新規Summary / 全Provider Call | 未圧縮推定入力 → 採用入力 | 推定削減 |
| --- | ---: | ---: | ---: | ---: |
| 新規生成 | 490.10 ms | 1 / 2 | 13,401 → 7,093 | 6,308 tokens（47.1%） |
| 再利用 | 316.30 ms | 0 / 1 | 13,622 → 7,314 | 6,308 tokens（46.3%） |
| 原文訂正後の失効確認・再計画 | 454.65 ms | 1 / 2 | 13,868 → 7,535 | 6,333 tokens（45.7%） |

訂正書込み自体は1.92 ms。失効確認と再生成を含む次Runの時間を分離していないため、454.65 msを失効検査だけの所要時間とは扱わない。

| 段階 / Call | 台帳へ受領した合成Usage input / output | 合成実費（micros） |
| --- | ---: | ---: |
| 新規 / summary | 6,768 / 46 | 6,860 |
| 新規 / answer | 7,093 / 8 | 7,109 |
| 再利用 / answer | 7,314 / 8 | 7,330 |
| 訂正後 / summary | 6,794 / 46 | 6,886 |
| 訂正後 / answer | 7,535 / 8 | 7,551 |

すべてCOMPLETE。合成単価はinput 1,000,000 micros／million tokens、output 2,000,000 micros／million tokens。これはAdapterから受領してCall台帳へ保存した合成Usageの検証であり、実Provider Usageや実請求額は未測定（NULL）である。実Provider呼出し0件。

| 通常Generationの共存計測 | 件数 | p50 | p95 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| 同期DB prepare／statement | 37,800 | 0.009 ms | 0.058 ms | 4.13 ms |
| 同期transaction（内部検証を含む） | 135 | 0.63 ms | 7.66 ms | 21.52 ms |
| 認証付き通常messages HTTP | 13 | 68.62 ms | 220.12 ms | 220.12 ms |
| event-loop間隔 | — | — | 57.25 ms | 147.46 ms |

計測wrapperの費用を含む。DB statement最大とtransaction全体最大を同じ値として扱わない。HTTPは重いprepareの間も成功したが、その遅延の上限保証は行わない。[生成・再利用・失効の測定JSON](benchmarks/map-mem-3b-summary.json)

## 長いSUMMARY／CALL／NOTEとHTTP共存

第2の測定は120段のSummaryと6段のNoteを含む合成依存グラフである。Summary Receiptは明示的なlineage fixtureで構成しており、実際のGeneration経路の測定は上の別試験に分離している。

後続Memoryの探索は265 CALL／6 NOTEを67 sliceで完了し、867.79 ms。1 sliceのCALL増分最大4を全sliceで照合した。Summary利用時の原本・依存検証は660.14 ms、元原文訂正後の失効検出は608.04 msであった。旧256 CALL閾値より長い依存を含む。

| 長い依存の共存計測 | 件数 | p50 | p95 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| Memory writer slice | 67 | 6.61 ms | 8.65 ms | 10.33 ms |
| 同期transaction（Memory・Summary検証） | 203 | 4.18 ms | 7.76 ms | 18.52 ms |
| 認証付き通常messages HTTP | 67 | 25.36 ms | 38.31 ms | 48.57 ms |
| event-loop間隔 | — | — | 29.21 ms | 46.63 ms |

最後の現物identity確認は6 Noteファイルで0.504 msだった。この同期metadata fenceは**一意な祖先Noteファイル数に比例する**。CALL／NOTE探索・reset・権限ページの有界性と、最後のstat照合の計算量を区別する。定数IOや、任意サイズのNote集合に対する一定遅延は保証しない。現物の鮮度確認をwatcherだけで代替しない。[長い依存とHTTPの測定JSON](benchmarks/map-mem-3b-lineage-coexist.json)

## 未検証と引継ぎ

要約の意味的正確性、決定事項・否定・数値・日時の保持、情報脱落、回答品質の比較はこの合成試験では未検証。MEM-3CでSummary有無比較、Recall@5、nDCG@10、正解SourceRef、誤引用、累積費用と再利用による回収、閾値／モデル／ブロックサイズを評価する。

実Providerの接続・実Usage／請求、実利用者データ移行、対象機器でのBackup／Restore・長時間稼働、TLS・鍵配置、索引再構築は本稼働前確認の集約工程へ引き継ぐ。今回新しい本稼働Gateは追加しない。
