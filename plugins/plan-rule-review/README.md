# plan-rule-review

Plan Mode 終了時（`ExitPlanMode`）に、プランがプロジェクトルールに準拠しているかを Claude 本体にレビューさせるプラグインです。Plan Mode 以外でドキュメントファイルに書いたプランも、ファイルを指定してエージェントにレビューを依頼できます（手動ファイルレビュー）。

## 背景

Claude Code の Plan Mode は実装前にプランを確認できる便利な仕組みですが、プランを承認するのはユーザー自身しかおらず、プロジェクトルール（`CLAUDE.md` / `.claude/rules/`）への準拠漏れが見落とされやすいという問題があります。

このプラグインは `ExitPlanMode` を `PreToolUse` フックで捕捉し、`plan-rule-review-run` スキルを起動してプランがプロジェクトルールに違反していないかをレビューさせます。違反があればプランを修正させてから実装に進ませることで、実装着手前にルール準拠を担保します。

ドキュメントファイル（例: `docs/plans/foo.md`）に書いたプランは、「docs/plans/foo.md を plan-rule-review でレビューして」のようにエージェントへ依頼すると、エージェントが `plan-rule-review-run` スキルにファイルパスを渡して起動します。この場合、結果（`VERDICT`）を報告するのみで、ファイルの編集やマーカー追記は行いません。

レビュー観点は **プロジェクトルール準拠チェックのみ** です（バグ・一般的なコード品質・スタイルは対象外）。

## しくみ

`PreToolUse(ExitPlanMode)` フックと `plan-rule-review-run` スキルが以下の流れで動作します：

1. Claude がプランを書き `ExitPlanMode` を呼ぶ → フックが発火する
2. プランに「レビュー済み・違反なし」を示すマーカー（`<!-- plan-rule-review: passed -->`）が含まれていれば、フックは即座に素通し（`ExitPlanMode` を許可）する
3. マーカーがなく、セッションあたりのレビュー回数が上限未満なら、`ExitPlanMode` を deny（拒否）し、「`plan-rule-review:plan-rule-review-run` スキルを実行せよ」という指示とプラン全文を Claude の context に注入する
4. Claude 本体は `plan-rule-review-run` スキルを起動し、その手順に従う:
   1. プラン全文から変更対象ファイルパスを抽出する
   2. `collect-plan-rules.mjs` にそのファイルリストを渡し、該当する `CLAUDE.md` / `.claude/rules/` ファイルのパス一覧だけを JSON で取得する（**glob 照合を機械的に行い、該当ルールを決定論的に絞り込む**）。グローバルルール（ルート直下 `CLAUDE.md`、および `paths` 未指定＝全ファイル適用の `.claude/rules/` ルール）は常に除外し、ディレクトリ階層由来の `CLAUDE.md` と `paths` が変更対象ファイルに一致したルールのみを返す
   3. 絞り込み結果が空（該当ルール0件）なら、サブエージェントを起動せず `VERDICT: PASS`（該当ルールなし）を出力する。該当ルールが1件でもあれば、レビュー専用のサブエージェント（general-purpose）を Task ツールで 1 つ起動する。サブエージェントは**絞り込み済みのパスのファイルのみ**を読み、プランのルール準拠を判定して、結果（`VERDICT: PASS` または `VERDICT: FAIL` ＋違反リスト）をテキストで本体に返す
   4. スキルは結果（1 行目が `VERDICT: PASS` / `VERDICT: FAIL`）を出力して終了する。スキル自体はプランの編集・マーカー追記・`ExitPlanMode` 呼び出しを行わない
5. 結果が `VERDICT: FAIL` なら、フックの reason の指示に従って本体が違反リストに沿ってプランを修正し（マーカーは付けずに）、再度 `ExitPlanMode` を呼ぶ
6. 結果が `VERDICT: PASS` のときのみ、フックの reason の指示に従って本体がプラン末尾にマーカーを追記して `ExitPlanMode` を呼ぶ → ステップ 2 で即座に許可される（違反のないプランは 1 回のレビューで通過する）
7. マーカーが付かないままレビュー回数が上限に到達すると、フックは素通し（`ExitPlanMode` を許可）し、無限ループを防ぐ

手動ファイルレビューでは、ステップ 1〜3 を共通のスキルがそのまま実行します（プラン本文は引数のファイルパスから読み込む）。フックを経由しないためマーカーや `ExitPlanMode` の処理は発生せず、`VERDICT` と違反リストが報告されるだけです。ファイルパスが指定されない場合は、パスの指定を求めて終了します。

レビュー判断は、プランを書いた本体とは独立した文脈のサブエージェントに委譲します。これにより、本体が自分の書いたプランを甘く自己レビューしてしまうバイアスを軽減します。どのルールファイルが該当するかは `collect-plan-rules.mjs` が `paths` frontmatter の glob 照合で機械的に絞り込むため、サブエージェントは渡されたパスのファイルだけを読めばよく、ルールファイル全体を列挙・照合する必要がありません。`ExitPlanMode` 経由では、本体はスキルが返した `VERDICT: PASS` 判定を受け取ったときのみマーカーを転記します。

### カスタマイズ

判定手順・判定観点・出力形式・サブエージェントへの指示文は [`skills/plan-rule-review-run/SKILL.md`](skills/plan-rule-review-run/SKILL.md) に Markdown で記述されています。判定の挙動を変えたい場合はこの `SKILL.md` を編集してください。`ExitPlanMode` 時の後処理（マーカー追記・プラン修正・再 `ExitPlanMode` の指示と厳守事項）は [`hooks/review-plan.mjs`](hooks/review-plan.mjs) の `buildReason` にあります。該当ルールの絞り込みロジックは [`skills/plan-rule-review-run/scripts/collect-plan-rules.mjs`](skills/plan-rule-review-run/scripts/collect-plan-rules.mjs) にあります。

## インストール

```
/plugin marketplace add aki77/claude-plugins
/plugin install plan-rule-review@plugin-hub
```

インストール後は Claude Code を再起動してください（フックは再起動後のセッションから有効になります）。

## 設定

| 環境変数 | 説明 | デフォルト |
| --- | --- | --- |
| `PLAN_RULE_REVIEW_MAX` | セッションあたりの最大レビュー回数（マーカーが付かないまま繰り返された場合の無限ループ防止上限） | `2` |

通常は違反のないプランにマーカーが付くことで 1 回のレビューで通過するため、`PLAN_RULE_REVIEW_MAX` は「マーカーが付かないまま `ExitPlanMode` が繰り返された場合」のセーフティネットとして機能します。

`0` を指定するとレビューを無効化できます（常に `ExitPlanMode` を許可）。

レビュー回数はセッション単位（`session_id`）で `${TMPDIR}/plan-rule-review-sessions.json` に記録されます。24 時間以上古いエントリは自動的にクリーンアップされます。

## 動作確認

Plan Mode でプランを作成し `ExitPlanMode` を呼ぶと、レビュー指示が注入されてプランが一旦ブロックされること、`PLAN_RULE_REVIEW_MAX` 回のレビュー後に通過することを確認します。

### フックスクリプトの単体テスト

```bash
HOOK=plugins/plan-rule-review/hooks/review-plan.mjs
rm -f "${TMPDIR:-/tmp}/plan-rule-review-sessions.json"

# 1. 正常なプラン → deny（レビュー指示を注入）
echo '{"session_id":"test1","tool_input":{"plan":"some plan"}}' | node "$HOOK"

# 1b. マーカーあり → 即素通し（出力なし）。count に関係なく通過する
echo '{"session_id":"test3","tool_input":{"plan":"some plan\n<!-- plan-rule-review: passed -->"}}' | node "$HOOK"

# 2. 上限到達（デフォルト2回）→ 3回目は素通し（出力なし）
echo '{"session_id":"test1","tool_input":{"plan":"some plan"}}' | node "$HOOK"
echo '{"session_id":"test1","tool_input":{"plan":"some plan"}}' | node "$HOOK"  # 出力なし

# 3. 異常入力 → 素通し（出力なし・exit 0）
echo 'not json' | node "$HOOK"

# 4. plan 不在 → 素通し（出力なし）
echo '{"session_id":"test1","tool_input":{}}' | node "$HOOK"

# 5. PLAN_RULE_REVIEW_MAX=0 → 常に素通し
PLAN_RULE_REVIEW_MAX=0 sh -c 'echo "{\"session_id\":\"test2\",\"tool_input\":{\"plan\":\"p\"}}" | node '"$HOOK"
```

## 前提

- `node` v22+ が `PATH` 上にあること（`plan-rule-review-run` スキルの `collect-plan-rules.mjs` が `node:fs/promises` の `glob` を使用するため）

## 既知の制限

- レビューの質はサブエージェントに依存する（フックはレビュー指示の注入とレビュー回数の管理のみを行う）
- グローバルルール（ルート直下 `CLAUDE.md`、および `paths` 未指定＝全ファイル適用の `.claude/rules/` ルール）は常にレビュー対象から除外される（確実に読み込み済みでプランに反映されている可能性が高いため）。そのため、これらのグローバルルールに関わる違反はこのプラグインでは検出されない
- 違反なしを示すマーカーは本体が付けるが、その判断はレビュー専用サブエージェントの `VERDICT: PASS` 判定に基づくよう指示しており、プラン作成者自身による甘い自己レビューのバイアスは軽減される。ただし担保は指示文の規律のみで、機械的検証（nonce 等）は行っていないため、本体がサブエージェントの判定を無視してマーカーを付ける可能性は理論上残る
- レビュー回数は `session_id` 単位で管理されるため、同一プランでも別セッションでは再度レビューされる
- `.claude/rules/` の `paths` による該当判定は `collect-plan-rules.mjs` が glob 照合で機械的に行うが、その入力となる変更対象ファイルの抽出は Claude 本体がプランから推測する（プラン段階では確定した diff が存在しないため）。抽出が不正確だと絞り込みも不正確になる
