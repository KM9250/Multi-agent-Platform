# DATA／MEM 本稼働直前の確認一覧

更新日：2026年12月2日（日本時間）。対象：DATA-1、MEM-1、MEM-2、MEM-3A／3B／3C。これは既存の保留事項を集約した一覧であり、新しい独立Gateや合格閾値を追加しない。

MEM-3Cの基準commitは `5725770f711553ca38fd18a98f327b2f767775da`（PR #42マージ）。本一覧の「評価環境」は隔離した架空データのLinux Cloud環境であり、利用者の実データ、対象運用機器、本番TLS配置とは異なる。評価環境の成功だけで「本稼働確認済み」に更新しない。実測commitと今回の試験結果は [MEM-3C](map-mem-3c.md) の証跡を参照する。

PR #43マージ後にGemini 3.8 FlashとGemini 4のコード対応・価格snapshot・mock検証を追加した。12月2日はPR #44実行指示書v1.1に従い、未送信の記録を根拠に初回live台帳を作成した。`b176b7f` で3.8 Flash／low／8,192のM01を開始したが、送信結果不明で停止し、S2の5件は未実行。[実測結果・台帳・復旧用archive](map-gemini-dev-smoke-results.md)を参照。実応答モデル版・Usage・実回答は未取得であり、本番確認済みとはしない。

過去の利用者指示による `user_paused`、有料送信0件、実費0円は当時の事実として保持する。PR #43当時の停止理由は書き換えない。今回の台帳は `TRANSPORT_OUTCOME_UNKNOWN` で停止し、確認済み費用推計0円＋未確定予約319.276667円を保持する。残高・クォータ不足とは断定せず、結果不明attemptを再送しない。

PR #43のF-01～F-04修正では、引用根拠対応、通常／索引／診断の費用内訳、custom datasetの束縛、trialの停止原因とresumeをオフラインで確認した。追加実費も0円。修正実装 `090e9e9` で評価器99件・全体2,661件が成功し、保存106試行を外部API 0件で再集計した。これは [前回修正の証跡](map-mem-3c.md#pr-43監査修正f-01f-04) であり、初回70件・全体2,614件と同様、今回のF-01-R1／F-04-R1修正後の試験件数へ読み替えない。今回の版・commit・結果は [追加修正v1.1](map-mem-3c.md#pr-43追加修正v11f-01-r1f-04-r1) に分ける。

今回の修正実装 `54e21f8` では型チェック・build、評価器108件、全体2,670件が成功した。保存106試行はreport v3のみで再集計し、scorer v2の採点結果・annotation・原回答・共有台帳を維持した。追加修正の外部API呼出し0件・追加実費0円は、後続実モデルの品質確認を意味しない。

状態の意味：`未確認` は対象環境で未実施、`一部確認` は限定環境／条件だけに証跡あり、`保留` は明確な停止条件あり、`確認済み` は記載した対象環境・commit・証跡の範囲内で完了。空欄の代わりに未確定事項を記す。

| 項目 | 状態 | 対象環境 | 確認したcommit | 証跡・既存手順 | 残作業 |
| --- | --- | --- | --- | --- | --- |
| 採用実Provider・モデル・設定 | 保留（S1送信結果不明） | 隔離MAP Cloud環境。実運用Hostは未確認 | S1実行 `b176b7f`、実装は `8a576ae` と同一 | [モデル対応](map-gemini-model-support.md)、[S1のreceipt／transport](map-gemini-dev-smoke-results.md#s1の観測と停止) | キー参照・設定・初回台帳は確認済み。要求3.8 Flash／lowの実応答modelVersion・Usage・完了回答を確認する。現在の不明attemptは再送せず、S1成功条件を満たすまでS2へ進まない |
| Providerエラー・取消・切断 | 一部確認（今回の不明結果で後続停止・予約保持） | 既存Linux合成試験とMAP Cloud。実運用Hostは未確認 | 初回 `bbc96f0`、F-04 `090e9e9`／`54e21f8`、今回 `b176b7f` | [MEM-3B検証](map-mem-3b-validation.md)、[停止原因とresume](map-mem-3c.md#pr-43監査修正f-01f-04)、[実測の停止と事後診断](map-gemini-dev-smoke-results.md) | Cloud Nodeは既存proxyを使う `NODE_USE_ENV_PROXY=1` が必要と事後GETで確認。元attemptの未送信は断定しない。本番の取消・切断・再起動と429分類は残作業。不明attemptは自動再送せず、実残高を使い切る試験も不要 |
| 単価・Usage計算・実請求 | 一部確認／実Usage不明／請求未照合 | 公式価格snapshot／ECB参考値、模擬台帳、今回live台帳 | 計算調査 `5725770`、F-02 `090e9e9`、今回 `b176b7f` | [料金事前確認](../test/fixtures/mem3-eval/price-preflight.json)、[費用内訳](map-mem-3c.md#pr-43監査修正f-01f-04)、[今回費用](map-gemini-dev-smoke-results.md#費用と保持予約) | 確認済み推計0円＋未確定予約319.276667円、上限1,000円・残予算680.723333円を維持。未知Usageを0にしない。通常／索引／診断、未配分予約、cached割引・税・手数料と請求を照合する。模擬額を実費へ加算しない |
| 実データ移行・照合 | 未確認 | 利用者の既存ブラウザー／実データを使う隔離移行先 | 合成移行の既存証跡はDATA-1文書。実データ確認commitは未確定 | [移行手順](map-data-1-migration.md#旧ブラウザからの移行)、[DATA-1検証](map-data-1-validation.md) | 元Export保全、Dry Run、件数／本文／版／Digest／時刻／添付／分類／旧ID対応を照合。別ブラウザーで再確認後に切替え。旧Storageの削除は別の明示操作 |
| Backup作成・別Root Restore | 一部確認 | Linux合成DB／Vault。対象機器・実媒体は未確認 | MEM-3B `64e17d0bee01de552cf586ed1d0b855e2c0d62a2` に試験記録。対象機器commit未確定 | [Backup手順](map-data-1-runbook.md#backup-and-restore)、[Summary Backup互換](map-mem-3b-validation.md#旧データmanifestbackup互換) | 対象機器で停止、`VACUUM INTO`、実媒体への保存、空の別Root復元、資格情報再設定、明示resume、原文・Memory・Summary由来・添付・削除状態を確認。Backup作成成功と復元成功を分ける。RPO／RTO／保持世代は運用者の既存方針を記録 |
| 索引再構築・Scope・引用 | 一部確認 | Linux合成原本／派生索引。実データ規模は未確認 | MEM-2／3Aの検証文書に各commit。基準 `5725770` へ継承 | [検索Host操作](map-mem-2.md#hostの操作)、[MEM-3A検証](map-mem-3a-validation.md) | 対象機器で原本から再構築、同期、現在権限、現行版／Digest／引用範囲を確認。Restore後の停止Profileを確認し、Dense再構築費用を事前予約。10万Messageのローカル性能測定と実Embedding送信を区別 |
| TLS・認証・秘密情報 | 未確認 | 実TLS／Reverse Proxy／利用端末／秘密管理 | 合成HTTP・build検査はDATA-1／MEM-3B文書。本番配置commit未確定 | [TLS／Cookie／Host／Origin](map-data-1-runbook.md#real-provider-and-tls-configuration)、[既存監査](map-data-1-pr38-audit.md) | 実証明書、接続Origin、proxy上書き、Secure Cookie、CSRF、logout・失効・権限を確認。キーはserver秘密管理のみ。旧bundleへキーを含めた履歴がある場合は既存のrotation／配布物撤去手順を実施 |
| 長時間・容量・停止・再起動 | 一部確認 | Linux合成Crash／BUSY／FULL。対象機器の継続稼働は未確認 | MEM-3B `64e17d0`、PR #42 `5725770` に回帰継承 | [Crash／Storageの記録](map-mem-3b-validation.md)、[Host statusと容量](map-data-1-runbook.md#backup-and-restore) | 対象機器で想定会話量・稼働時間・同時処理条件を記録し、容量警告、停止、再起動、cancel、切断、lockの回復を確認。不明Usage／予約が残る場合に再送しないことを確認 |
| 対象OS／Filesystem | 未確認 | 対象OS、実ディスク権限、Backup媒体 | Linux合成境界はDATA-1文書。対象OScommit未確定 | [DATA-1未実施項目](map-data-1-validation.md#未実施gateと利用手順)、[移行・復元](map-data-1-migration.md#空の別領域へのrestoreと再開) | Windowsを使用する場合は既存保留のJunction／Reparse Point／大文字小文字等を確認。対象機器未指定のままLinux結果を代用しない |
| 残るMemory／Archive／Summary実品質 | 保留（実回答未取得） | 架空日本語fixture、M01検索と送信用Contextのみ観測。実利用者データは未確認 | 合成 `bbc96f0`、再採点 `090e9e9`、再集計 `54e21f8`、今回 `b176b7f` | [60ケースfixture](../test/fixtures/mem3-eval/)、[今回の分類別結果・agent_review](map-gemini-dev-smoke-results.md#ケース別品質と分母) | M01 Memory Recall@5は1/1、原文供給1/1。回答品質は保留1、残り5件は未実行、診断nDCGも未観測。意味判定を成功扱いせず、現行設定を維持。Summary off／auto・heldout・実データ品質は別途残る |

MEM-3Cのオフライン証跡は [統合試験](benchmarks/map-mem-3c-integrations.json) と [性能測定](benchmarks/map-mem-3c-performance.json)。これらは合成Provider／隔離環境の証跡で、有料API呼び出しは0件。対象機器の確認済み状態へ読み替えない。

元となる合意事項は [DATA-1運用手順](map-data-1-runbook.md)、[DATA-1監査](map-data-1-pr38-audit.md)、[MEM-3A後続工程](map-mem-3a.md#後続工程と本稼働gate)、[MEM-3B引継ぎ](map-mem-3b.md)、[MEM-3B未検証事項](map-mem-3b-validation.md#未検証と引継ぎ)。古い文書に書かれた「未実装」は当該工程時点の説明であり、今回の現行機能一覧へ転記しない。

対象環境で確認するときは、日時（タイムゾーン付き）、コードcommit、設定digest、操作者、証跡の保存先、結果、残作業を該当行へ追記する。過去の行や合成試験の制約を消さず、実際に確認した範囲だけ状態を更新する。

初回実装の段階別0円と106試行の合成実行、70件の評価器試験、2,614件の全体回帰は [初回実装の記録](map-mem-3c.md#初回実装の記録監査対象4d46614)。F-01～F-04の修正後の試験・保存結果再集計は [監査修正記録](map-mem-3c.md#pr-43監査修正f-01f-04)、今回の残件2件は [追加修正v1.1](map-mem-3c.md#pr-43追加修正v11f-01-r1f-04-r1) を参照する。いずれも実Providerの品質・実請求・本番配置を確認済みとはしない。

PR #43は監査後に利用者がマージ済み。後続モデル対応は [専用文書](map-gemini-model-support.md) に記録した。初回実測の共通台帳は `/workspace/work/mem3c-evaluation/ledger/live`。今後もこの台帳を引き継ぎ、予算・保持予約・停止履歴を消さない。現在はS1の完了条件未成立のため、実測結果に記載した照合・再開条件を満たすまで追加送信を行わない。全モデル実測を開始条件に追加したり、対象運用機器の確認済み状態に読み替えたりしない。