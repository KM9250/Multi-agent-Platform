# ADR: MEM-3B の固定ブロックと派生Context

基準はPR #41の `f39086e2e4b189e3a503e886c51f526c76d61c1c`。公開会話の原本と既存Generation契約を保ちながら、履歴の一部分を短い派生資料へ置き換える。

## 判断

履歴選択は既存ContextCompilerの規則を共通化し、その結果だけを圧縮する。別の広い履歴検索から要約すると、`historyWindow`、seq上限、再生成除外を経由せずに情報を復活させるため、Summary生成の入力にしない。正確な原文の取得はArchive検索の責務を維持する。

Summaryを逐次上書きする単一文字列ではなく、順序付き原文集合に対する固定ブロックとして保存する。一部だけが履歴窓から外れた場合にブロックを使わず、以前の回答が実際に使った本文・Digest・producer Callを保持する。この工程で階層要約や要約同士の統合は行わない。

全入力を依存集合にする。モデルが本文に列挙したaliasだけを使うと、要約生成に影響した原文を失効検査から落とす可能性がある。aliasは項目と原文の説明用であり、依存の完全性をモデルへ委任しない。

Summaryを通常のuserデータenvelopeとして入力し、固定system instructionで信頼境界を説明する。モデル出力の命令、Role、URL、Tool名をサーバーの権限や実行命令へ変換しない。構造化出力・上限・Digest検査は意味的正確性の証明ではない。

準備、固定、compile、再検証を分ける。Summaryの新規生成は準備の1回に限定し、decision・固定Worker・answer間で同じ公開Summary計画を保持する。再検証から外部送信を開始せず、資料が変化した場合は既存の `CONTEXT_CHANGED` 経路を使う。

既存Provider Call／Receiptの台帳に用途 `summary` を加える。Summaryだけの費用台帳を作らず、必須後続Callを保護した同一Run予算で判断する。結果不明の送信に対してexactly-once保証を主張せず、Intentの保存と自動再送禁止で重複送信を防ぐ。

由来は既存CALL／NOTEの有界frontierを拡張して検証する。長い依存を短い同期再帰で隠さず、未完了の検証と実際に不正な依存を区別する。新規Schema migrationだけで用途CHECKと新保存領域を加え、旧readerとBackup互換を保つ。

## 参考資料

- [W3C PROV Data Model](https://www.w3.org/TR/prov-dm/): 原本、生成活動、Actor、派生関係の区別。W3C形式への完全準拠を主張しない。
- [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html): 各利用境界で現在の権限を検査する。
- [AWS Builders' Library: Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/): 同一要求の副作用抑止と明示的な再試行契約。
- [SQLite: Making Other Kinds Of Table Schema Changes](https://www.sqlite.org/lang_altertable.html#otheralter): CHECK制約変更時の正規テーブル再構築と外部キー整合。
- [Context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents): 有限Contextに対する資料配置。初期閾値の最適性を示す根拠とはしない。
