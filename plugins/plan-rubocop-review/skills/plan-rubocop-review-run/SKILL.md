---
name: plan-rubocop-review-run
description: "プラン（Plan Mode のプランまたはプランを記述したドキュメント）内の Ruby コードブロックを RuboCop で検証する。plan-rubocop-review フックから起動されたとき、またはユーザーがドキュメントファイルのプランを plan-rubocop-review で検証するよう明示的に依頼したときのみ、このスキル名で明示起動されて実行する。一般的なレビュー依頼では起動しない。"
argument-hint: "[plan-file-path]"
allowed-tools: Bash, Read
user-invocable: false
model: haiku
---

プラン（Plan Mode のプラン、またはプランを記述したドキュメント）に含まれる **Ruby コードブロック** を、実装着手前に RuboCop（プロジェクトの `.rubocop.yml` 準拠）で検証し、判定結果（VERDICT）と検証サマリを出力します。

検証対象は **プランに実際に書かれた ` ```ruby ` コードブロックのみ** です。コードブロックが無いプラン、配置パスが特定できないコードブロックは検証できません。「検証された」という偽の安心感を避けるため、**出力には必ず「検証したブロック数・スキップしたブロック数・違反件数」を含めて**ください。

**このスキルがやらないこと:** プランやファイルの編集、マーカーの追記、`ExitPlanMode` の呼び出しは、このスキルでは一切行わない。ファイル指定（手動）で起動された場合は、ファイルを編集せず結果の報告のみ行う。出力後に何をするかは、このスキルを起動した呼び出し元の指示に従うこと。

**前提:**
- すべてのツールは正常に動作する前提で使うこと。動作確認のための試し打ちはしない。
- 検証先プロジェクトで `bundle exec rubocop` は **使える前提** でよい。事前に `--version` 等で存在確認する必要はない（万一使えなければラッパが `rubocopAvailable: false` を返すので、その分岐で検証不能として扱う）。
- ファイルは一切作成・変更しない。検証は `--stdin` でメモリ上で行う。

## プラン本文の取得

次の優先順位で検証対象のプラン全文を取得する。

1. `$ARGUMENTS` にファイルパスが指定されていれば、そのファイルを Read で読み、全文をプランとする。
2. 指定がなければ、このスキルを起動した指示（フックの reason）の中の `<<<PLAN` と `PLAN` で囲まれたブロックの間のテキストをプラン全文とする（複数行の Markdown であるため引数では渡されない）。
3. どちらも無ければ、プランのファイルパスを指定するよう伝えて終了する（以降の手順は実行しない）。

取得したプランに対し、以下の手順を厳密に実行してください。

## 手順1: Ruby コードブロックと配置パスを抽出する

プラン全文から ` ```ruby ` ～ ` ``` ` で囲まれた Ruby コードブロックをすべて列挙する。各ブロックについて、**そのコードの本来の配置パス**（リポジトリルート相対）を推定する:

- コードブロック直前の見出し・文から推定する。例:
  - 「`app/models/article.rb` を以下のように作成する」→ `app/models/article.rb`
  - 「### `spec/models/article_spec.rb`」→ `spec/models/article_spec.rb`
- パスは RuboCop の Include/Exclude・Cop 発火条件に使われるため、**本来の配置パスを正確に**推定すること。曖昧なら配置されるディレクトリの慣例（`app/models/`, `app/controllers/`, `spec/` 等）から補う。
- **「実装時に決定」「TBD」「未定」などの明示的不確定ワードが直前にある場合は、モジュール・クラス名からの慣例パス推定を試みずスキップする。**
- **どうしても配置パスが特定できないブロックは検証をスキップ**し、スキップしたことを記録する（手順3の検証サマリに含める）。
- ` ```ruby ` 以外の言語ブロック（`bash`, `yaml`, `json` 等）、言語指定のないブロックは対象外。

検証対象ブロックが 1 つも無ければ手順3へ（`VERDICT: PASS`・検証対象ブロックなし）。

## 手順2: RuboCop で検証する

検証先プロジェクトのルート（`.rubocop.yml` がある場所＝通常はカレントディレクトリ）で、抽出したブロックを次の補助スクリプトに渡す。**stdin 経由で JSON を渡す**こと（コードに改行・特殊文字が含まれるため引数では渡さない）。

`echo` でインラインに渡すとコード中の改行・クオートが壊れやすいため、**いったん JSON ファイルを書いてから `cat` で渡す**こと:

```bash
# 1. blocks JSON を一時ファイルに書く（code には実際の Ruby ソースを改行込みで入れる）
cat > /tmp/plan-rubocop-blocks.json <<'JSON'
{
  "blocks": [
    { "path": "app/models/article.rb", "code": "class Article < ApplicationRecord\n  validates :title, presence: true\nend\n" }
  ]
}
JSON

# 2. 検証先プロジェクトのルートで実行する
cat /tmp/plan-rubocop-blocks.json | node ${CLAUDE_PLUGIN_ROOT}/skills/plan-rubocop-review-run/scripts/rubocop-stdin.mjs
```

`code` フィールドには Ruby ソースを正しい改行・インデントで入れること（JSON 文字列としてエスケープする）。`path` はそのコードの本来の配置パス。

スクリプトは各ブロックを `bundle exec rubocop --server --stdin <path> --format json --force-exclusion` で検証する。`--server` により初回呼び出しで RuboCop サーバが起動・常駐し、2 ブロック目以降はそれを使い回してブート時間を削減する。全ブロック検証後にスクリプトが `--stop-server` でサーバを停止するため、常駐プロセスは残らない。検証結果は次の JSON で返る:

- `rubocopAvailable: false` → このプロジェクトで `bundle exec rubocop` が使えない、または入力不正。**検証不能** として手順3へ（`VERDICT: PASS`・検証不能）。
- `rubocopAvailable: true` → `results` に各ブロックの `offenseCount` と `offenses`（`cop` / `message` / `line` / `severity` / `correctable`）が入る。`totalOffenses` が総違反数。

## 手順3: 結果を出力する

次の形式で出力して終了する:

- 1 行目に `VERDICT: PASS` または `VERDICT: FAIL` を出力する。
  - `VERDICT: PASS`: `totalOffenses === 0`（全ブロック違反なし、またはスキップのみ）、検証対象ブロックなし、または `rubocopAvailable: false`（検証不能）のとき。検証対象ブロックなし・検証不能の場合は、その旨を続けて 1 行添える。
  - `VERDICT: FAIL`: `totalOffenses > 0`（違反あり）のとき。
- 続けて検証サマリを出力する: 検証した Ruby コードブロック数、配置パス不明等でスキップしたブロック数、検出した違反件数。RuboCop が使えず検証できなかった場合はその旨。プランにコードブロックが無い／パス不明でスキップした場合は、**「検証していない」ことを明示**する（「Ruby を含むプランは必ず RuboCop 検証された」という誤解を防ぐため）。
- `VERDICT: FAIL` の場合は、ブロックごとの違反リスト（配置パス・`cop`・`message`・`line`・`correctable`）をそのまま続けて出力する。

出力後は何もせず終了する。プラン・ファイルの編集、マーカー追記、`ExitPlanMode` の呼び出しはこのスキルでは行わない（呼び出し元の指示に従う）。

### 厳守事項

- ファイルを作成・変更して検証してはならない。必ず `--stdin` で検証する。
- 検証対象は ` ```ruby ` ブロックのみ。プラン本文の自然言語記述から Ruby コードを「想像して」検証してはならない（書かれていないコードは検証対象外）。
- 配置パスは推定だが、推定できないブロックは検証をスキップする（誤ったパスで検証すると Include/Exclude が誤って効き、検証が無意味になる）。
