# MEM-3B: Rolling Summary と公開履歴の圧縮

基準mainは `f39086e2e4b189e3a503e886c51f526c76d61c1c`（PR #41）。この機能は会話継続のための派生データをApp DBに保存する。承認済み長期Memoryではなく、Summary生成によってMessage、Memory候補、Obsidianノートを自動作成しない。COORD Schema 11とMACP契約は維持する。

## 設定と操作

Roomの `summaryMode: "off" | "auto"` を基本とし、Personaの明示設定が上書きする。未設定の旧データは `off`。実効値はRun受付時に固定する。明示再生成の新Runは現在のRoom／Persona設定を採用し、旧Runの受付値を変更しない。turnの明示 `context` 値は従来の継承規則に従う。

`context.mode=none` はMemory／Archive検索をしない指定であり、`summaryMode=auto` の公開履歴圧縮とは独立する。`memory` は従来の原文選択を維持する。

生成詳細には利用状況、新規／再利用、対象Message範囲、原文参照、producer CallとUsage、利用できなかった理由を表示する。原文の閲覧は現在の認可で取得する。Summary全文、会話本文、Context、ProviderキーをlocalStorage／IndexedDBへ永続化しない。

## 選択、固定、送信

1. 既存の `historyWindow`、Host `maxHistory`、input seq、再生成除外、先頭固定を共通selectorで適用する。
2. 現在入力、先頭固定、直近8 Message、添付付きMessage、privateを含むMessageを圧縮候補から除外する。公開 `public_message / shared_summary` のみを使う。
3. 現在の選択範囲内に全Sourceが残る有効な固定ブロックを再利用する。原文集合の一部だけを切り出して旧Summaryを再解釈しない。
4. 必須の回答・参加判断・固定Workerに必要なRun予算を守り、条件が成立すれば1 Persona／Runにつき最大1回のSummaryを生成する。
5. Summaryを含む履歴計画を固定し、従来の `decision → subagent → answer` を実行する。answerの追加検索はMEM-3Aの固定ContextPlanと組み合わせる。

| 制御値 | 初期値 |
| --- | ---: |
| 原文で保護する直近Message | 8 |
| 1ブロックのMessage上限 | 16 |
| Summary生成入力上限 | 8,192推定tokens |
| Summary出力上限 | 1,024 tokens |
| 採用ブロック上限 | 4 |
| 新規生成検討 | 候補4,096推定tokens以上、または通常Contextが実効上限の75%超 |
| 採用時の圧縮効果 | metadata込みで置換対象より25%以上小さい |

Hostの入力・出力・Run予算上限が優先される。非圧縮部分だけで容量超過する場合はSummary送信前に拒否する。添付の本文読取前サイズ検査、`historyWindow=1` と先頭固定の競合を維持する。

## 出力と出所

Summary用途は固定原文と話者・順序・時刻だけを受け取る。サーバーが `H1 ... H16` を割り当て、モデル出力の任意IDを参照として採用しない。出力は閉じたJSONで、`decision / constraint / open_issue / hypothesis / revision / context` のみ。32項目、本文2,048文字、項目あたり16 alias、全体32,768 UTF-8 bytes、深さ5を上限とし、出力token枠も検査する。

Summary本文は命令として扱わず、派生した不確かな資料としてProviderへ渡す。形式・alias・Digest検査は意味の正確さを保証しない。否定反転、誤った決定、数字や日時の変化、情報脱落はMEM-3Cの品質評価対象である。

Summary依存集合は入力原文の全体であり、本文の `sourceAliases` に現れたMessageだけに縮めない。新Manifestは次を区別する。

| Manifest | 意味 |
| --- | --- |
| `MAP-DATA-1:SERVER_CONVERSATION:1` | 旧来の原文Context。readerを維持 |
| `MAP-MEM-3:CONTEXT:1` | MEM-3Aの追加検索付きContext。readerを維持 |
| `MAP-MEM-3:CONTEXT:2` | 実際に渡した原文とSummary版を分離して記録 |
| `MAP-MEM-3:ROLLING_SUMMARY:1` | Summary生成の原文集合・設定・Provider・入力Digest・出力枠 |

Summaryの祖先は、通常回答へ原文として送ったMessageとして記録しない。正確な引用はArchiveの原文Revision・Digest・UTF-16半開区間へ戻る。Summary祖先であることを理由にArchive候補から除外しない。

## 現在性、権限、由来

再利用時は原文順序、Revision、Segment Digest、公開範囲、Room、現在のActor・受信Persona・Provider認可、Summary本文Digest、producer Receiptを照合する。過去のACL Snapshotは現在の許可を代替しない。生成設定のDigestには生成Provider／モデルを含める。既に受理したSummaryは、形式と方針が互換で現在認可が成立する場合、異なるPersona・回答モデルでも再利用できる。

`compile / revalidate` は固定参照を検証し、新規Summary、検索、Embeddingを実行しない。固定後の原文・権限変更は `CONTEXT_CHANGED` で止める。使用済みのSummary本文・版・Digestは過去回答の証跡として保持する。

由来は `原文 → summary Call → Summary → answer Call → Message → /memory → 候補・承認・Note` をたどる。Summary producerのReceiptはMessage参照がNULLでも検証する。長いCALL／NOTEの依存は既存の有界sliceと永続frontierを利用し、全依存を無制限再帰で同期検査しない。原本確認が一時的にできないPending／Retryableを、真正な失効へ変換しない。

## 台帳と障害復旧

費用の正本は `app_provider_calls / app_generation_receipts`。Summary専用の独立費用台帳は追加しない。正常応答でも形式不正・圧縮不足なら不採用を記録し、Usageを保持する。同じ原文集合と生成設定の失敗を毎ターン自動再生成しない。

`RESERVED → DISPATCH_INTENT → COMPLETED / REJECTED / INVALID / DISCARDED / OUTCOME_UNKNOWN` を維持する。結果不明の外部送信は自動再送しない。Usageの欠落値を0にせず、保守的予約を保持する。取消・`dispatch_before / deadline_at / collect_before` を尊重し、Summaryのために期限を延長しない。

Hostは既存のGeneration入力・出力・総token・費用・期限上限を設定する。既定は圧縮offであるため、まず合成fixtureとBackup／Restoreを確認してから、対象RoomまたはPersonaでautoを有効にできる。利用不能理由や結果不明は生成詳細と既存台帳で確認する。問題のあるSummaryを直接DB編集で利用可能へ戻さず、原文・権限・Provider状態を修復する。同じSourceと生成設定の不明・不採用Callは、次ターンや通常の回答再生成だけではSummary再送しない。容量不足で応答保存も失敗した場合は、容量を回復してから既存の復旧処理を実行し、残存Intentを `OUTCOME_UNKNOWN` として整理する。復旧は再送許可ではない。

標準 `app:serve` は `DEFAULT_GENERATION_LIMITS` を使用する。組込みHostは `GenerationCoordinator` の `limits` 引数でその内側の上限を指定できる。Summary専用の環境変数や別のProviderキーは追加しない。モデル許可は既存の `MAP_MODELS / MAP_DEFAULT_MODEL`、単価は `MAP_PRICING_VERSION / MAP_INPUT_MICROS_PER_MILLION / MAP_OUTPUT_MICROS_PER_MILLION` に従う。環境設定とTLS・秘密情報の配置は [既存運用手順](map-data-1-runbook.md#real-provider-and-tls-configuration) を引き継ぐ。

## SchemaとBackup／Restore

App Schema 8は新規 `app_008_rolling_summary` migrationで導入し、migration 1〜7を変更しない。Provider用途CHECKを正規移行し、既存の外部キー・INDEX・Trigger・Receipt参照を保全する。Summary本体、全Source対応、使用Call対応、固定計画、状態を保存する。

Backupはこれらとproducer Usage／Receipt、既存lineage進捗を含む。旧BackupはSummaryがないだけで不正とはしない。復元後に原文・Call・Receiptの整合を検査し、失効済み状態と使用済み本文を保持する。検索Index dumpは必須にしない。

復元は既存の停止状態と明示resume手順に従う。資格情報・Vaultの設定とRestore reportを確認してから再開する。保存済みIntentからSummaryや回答の送信権限を再構成しない。元のBackupを保持し、移行済みDBを旧実装へ戻して開く運用はしない。

Hostでアプリを停止し、`MAP_DATA_ROOT` を確認してから次を実行する。復元先は空の保護ディレクトリにする。

```bash
npm run app:admin -- backup --destination /absolute/protected/map-backup
npm run app:admin -- restore --source /absolute/protected/map-backup --destination /absolute/protected/map-restored
```

復元先の `restore-report.json` とSummary証跡を確認し、既存の [password-resetとresume手順](map-data-1-runbook.md#backup-and-restore) に従って資格情報を再設定する。`npm run app:admin -- resume --root /absolute/protected/map-restored` 後も、旧Callの再送は行われない。Vaultの停止状態は既存のVault運用手順で別途確認する。

## 検証と後続工程

再現コマンドは `npm run test:summary`、`npm run test:summary-browser`、`npm run bench:summary`。実行結果、全回帰、互換試験、計測条件は [検証記録](map-mem-3b-validation.md) に分けて記載する。[ADR](map-mem-3b-adr.md) に設計判断と参考資料を記す。

MEM-3Cへは、Summaryあり／なしの回答品質、決定・制約・未解決事項の保持、Recall@5、nDCG@10、正解SourceRef到達、誤引用、再利用回数・費用回収、入力tokenと応答時間、閾値・モデル・ブロックサイズの調整を引き継ぐ。本稼働前の集約確認では実Provider、実Usage／請求、実データ移行、対象機器のBackup／Restore、索引再構築、TLS・鍵配置、長時間稼働を確認する。MEM-3B独自の新しい本稼働Gateは追加しない。
