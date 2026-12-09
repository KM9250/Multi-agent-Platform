# 合成ターンでの参加判定の比較

合成データだけを入れた一時DBで、資料受付（A）と照明（B）を含む10ターンを実行した。候補19行のうち、従来のDecisionを通った12行で3社のアダプターに同じ質問と公開情報を渡した。宛先・メンション・内部メモ・再生成で決まる7行の模擬POSTは0件。D08の無効なCと履歴上のD、D10の再生成対象外のBは候補台帳で理由を確認できる。[全候補と比較結果](comparison.json) ／ [19行の実行結果の画面](map-baseline.png)

補正前のMAP判定との一致はOpenAIが10/12、Googleが7/12、Jevが8/12。D06のAは `IGNORE`、D07のAは `STAMP:THINK` から、いずれもfallbackで文章回答になった。JSONの `normal.metrics.byProvider` に補正前の三択とのクロス集計、`fallbackChanges` に補正箇所を収録した。

| D01・資料受付（MAPの補正前はRESPOND） | OpenAI | Google | Jev | 成立 / 依頼 | MAPと一致 / 成立 | 全社一致 / 3社成立 |
| --- | --- | --- | --- | ---: | ---: | --- |
| 正常 | RESPOND | STAMP | IGNORE | 3/3 | 1/3 | 0/1 |
| Googleのみ503 | RESPOND | 判定不能 | IGNORE | 2/3 | 1/2 | 該当なし（分母0） |

ペア別一致率の分母は、比較する両社の判定が成立した行数とした。503の例ではOpenAI–Jevが0/1で、Googleを含むペアの分母は0。異常系5通りは `faults` に独立して記録した。[同じ入力による正常・503比較の画面](d01-normal-and-503.png)

## 再現と検証

基準のmainは `3deb742b28762202e287fab3f1a23c1221012270`、試験を実行したコミットは `9586ec75016cd5a412d0df243576fe88a8598713`。Node.js v24.22.1、npm 11.9.0。リポジトリのルートで `npm ci` 後に次を実行する。同じ入力で2回出力したJSONはバイト単位で一致した。

```sh
node test/bench/offline.mjs npm run test:participation-shadow
node test/bench/offline.mjs npm run --silent eval:participation-shadow > comparison.json
```

| 検証 | 結果（試験は PASS / FAIL / SKIP / CANCEL） |
| --- | --- |
| 型チェック・本番ビルド | ともに終了コード0 |
| 参加判定の専用試験 | 7 / 0 / 0 / 0 |
| 参加判定CLI × 2 | 各回10ターン、正常36件・異常14件の模擬POST、終了コード0 |
| 3社アダプター試験（専用試験を含む） | 88 / 0 / 0 / 0 |
| 既存のアダプター評価CLI | 4ケース × 3社の12組成立、終了コード0 |
| Neutral baseline | 23 / 0 / 0 / 0 |
| MEM-3評価基盤 | 122 / 0 / 0 / 0 |
| 全体試験 | 2877 / 0 / 0 / 0 |

10回のコマンド、終了コード、出力のSHA-256を記録した。ZIPには各実行の標準出力・標準エラーと、新CLIの接続トレース2回分が入っている。[検証一覧](verification.json) ／ [原ログ](run-logs.zip) ／ [既存CLIの出力JSON](adapter-regression.json)

キーを渡さず全コマンドを既存のオフラインラッパーで実行し、各アダプターにメモリ内で応答する模擬fetchを渡した。新CLIの2実行でIPv4/IPv6の `connect` 試行は各0件。今回の実Provider送信は0件、実費は0円。

比較前後で一時DBのDecisionは21件、リアクションは2件、公開メッセージのセグメントは全リビジョンで28件、生成呼出し・呼出し台帳は各25件だった。SQLite累計変更数も638のままで、観測による追加書込みは0件。DB全体の件数にはD10の準備ターンを含む。

実モデルによる判定品質、Jevの実アカウントのモデルID、実課金は未検証。Jevの `mock-jev` は合成IDで、Googleは模擬の正常応答でも応答モデルを報告しない。将来の品質評価には、各担当に許容する行動を独立に定める必要がある。
