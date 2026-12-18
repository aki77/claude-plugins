# pr-plan-artifact

ローカルでもクラウドでも、Claude Code が `gh pr create` / `gh pr ready` を実行したとき、そのセッションで最後に使った Plan モードのプランファイル（`.claude/plans/*.md`）を、`gh pr-artifact publish` で PR アーティファクト「Plan」として自動登録するプラグインです。

## 背景

Plan モードで作ったプランは PR のレビュー時にも参照したいのですが、PR 本文へは手で貼るしかありません。PR アーティファクトに登録しておけば、レビュアーは PR 上でプランを読めます。このプラグインは、PR を出す（または draft を ready にする）タイミングでその登録を自動化します。

## しくみ

`PostToolUse(Bash)` フックが、transcript から最後の `planFilePath` を探し、ファイルがあれば同期的に publish します。publish は数秒で終わるため、バックグラウンド起動やロックは使いません。

```mermaid
flowchart TD
  A["PostToolUse Bash"] --> B{"command が gh pr create か ready を含むか"}
  B -->|含まない| Z["exit 0"]
  B -->|含む| C["transcript から最後の planFilePath を取得"]
  C --> D{"ファイルが存在するか"}
  D -->|なし| Z
  D -->|あり| E["gh pr view で PR 番号を取得"]
  E -->|PR なし| Z
  E --> F["gh pr-artifact publish で Plan として登録 コミット紐付けなし"]
  F -->|成功| G["systemMessage で登録を通知"]
  F -->|失敗| H["systemMessage で警告"]
```

- 拾う `planFilePath` は、Claude Code 本体が transcript に書く次の attachment のうち最後に現れたもの
  - `attachment.type = plan_mode`（Plan モード中）
  - `attachment.type = plan_mode_exit`（Plan モード終了時）
  - `attachment.type = plan_file_reference`（コンテキストクリア後の実装セッションなど）
- `ExitPlanMode` の tool_use 入力にも `planFilePath` があるが、モデルが入力を作るため使わない（プロンプトインジェクションなどで任意のファイルを公開させられるのを防ぐ）
- 公開するのは、拡張子が `.md` で、シンボリックリンクではない通常ファイル、かつ 1MB 以下のものだけ。条件を満たさなければ何もしない
- アーティファクト名は固定で `Plan`。同名は上書き更新されるので、`gh pr ready` で再実行されても冪等
- プランは `--body-file` で渡す（パス中の `#` などが本文として解釈されるのを避けるため）
- draft の PR でも、クラウドセッション（`CLAUDE_CODE_REMOTE=true`）でも動く
- どこで失敗しても exit 0 で素通しにする

## インストール

```
/plugin marketplace add aki77/claude-plugins
/plugin install pr-plan-artifact@plugin-hub
```

インストール後は Claude Code を再起動してください。有効範囲はプラグインの有効化（`enabledPlugins`）だけで制御します。設定ファイルはありません。

## 動作確認

1. Plan モードでプランを作って承認し、実装してブランチを push する
2. Claude Code に `gh pr create` で PR を作らせる
3. 「PR #N にプラン（...）をアーティファクト Plan として登録しました」の `systemMessage` が出ることを確認する
4. `gh pr-artifact list <N>` で `Plan` が登録されていることを確認する
5. `gh pr-artifact list <N> --commit all` で、コミットに紐付かないバージョンとして登録されていることを確認する
6. 同じ PR で `gh pr ready` などを実行しても、`Plan` が上書き更新されるだけで増えないことを確認する

## 前提

- `node` / `gh` が `PATH` 上にあること
- `gh` が認証済みで、PR のブランチが push 済みであること
- `gh pr-artifact` 拡張（preview）が導入済みであること。未導入だと publish に失敗し、警告の `systemMessage` が出る

## 既知の制限

- `gh pr (create|ready)` の判定は文字列の一致なので、`echo` の引数などに含まれていても発火しうる（プランファイルの存在確認と PR の取得で実害は抑えられる）
- セッションで最後に使ったプランが、その PR と無関係でも `Plan` を上書きする（たとえば別の作業のプランを参照したあとに、無関係な PR を作った場合）
- PR は `gh pr view`（現在のブランチの PR）で取得するため、`gh pr ready 123` のように別ブランチの PR を指定した場合は、現在のブランチの PR に登録される（または PR がなければ何もしない）
- コミットには紐付けない（`--commit ""`）ため、PR にコミットを追加しても `Plan` はコミットごとの版としては残らない
