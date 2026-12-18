#!/usr/bin/env node
// PostToolUse(Bash) フック。`gh pr create` / `gh pr ready` を実行したとき、
// そのセッションの transcript で最後に使われたプランファイル（planFilePath）を
// `gh pr-artifact publish` で PR アーティファクト「Plan」として登録する。
//
// - draft の PR でも、クラウドセッション（CLAUDE_CODE_REMOTE）でも動く
// - コミットには紐付けない（--commit ""）
// - 同名のアーティファクトは上書き更新されるため、再実行しても冪等
//
// フックはどこで失敗しても exit 0 で素通しにする（Claude の作業を妨げない）。
// publish の失敗だけ systemMessage で警告する。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const THIS_FILE = fileURLToPath(import.meta.url);
const ARTIFACT_NAME = "Plan";
const MAX_PLAN_BYTES = 1024 * 1024;

// ---- 純粋関数 ----------------------------------------------------------------

// 厳密なシェル解析はしない。誤検知しても PR 取得とファイル存在確認で被害は抑えられる。
export function isTargetCommand(cmd) {
  return typeof cmd === "string" && /\bgh\s+pr\s+(create|ready)\b/.test(cmd);
}

// JSONL の行配列から、最後に現れた planFilePath を返す。なければ null。
// 対象は Claude Code 本体が書く attachment（plan_mode / plan_mode_exit / plan_file_reference）の
// planFilePath だけ。モデルが入力を作る ExitPlanMode の tool_use は、任意のパスを
// 公開させられる余地があるため使わない（承認時には plan_mode_exit も記録される）。
// 末尾から走査し、最初に見つかった行で打ち切る。
export function findLastPlanFilePath(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"planFilePath"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const p = entry?.attachment?.planFilePath;
    if (typeof p === "string" && p !== "") return p;
  }
  return null;
}

// 公開してよいプランファイルか。.md 拡張子・シンボリックリンクでない通常ファイル・サイズ上限内。
// stat は lstat の結果（{ isFile(), isSymbolicLink(), size }）。
export function isPublishablePlan(planPath, stat) {
  return (
    planPath.endsWith(".md") &&
    !!stat &&
    !stat.isSymbolicLink() &&
    stat.isFile() &&
    stat.size <= MAX_PLAN_BYTES
  );
}

// `gh pr view --json number` の出力から PR 番号を返す。不正は null。
export function pickPrNumber(json) {
  try {
    const { number } = JSON.parse(json);
    return Number.isInteger(number) ? number : null;
  } catch {
    return null;
  }
}

// `--body-file` を使い、パス中の `#` などが本文として解釈される問題を避ける。
// `--commit ""` でコミットには紐付けない。
export function buildPublishArgs({ prNumber, planPath }) {
  return ["pr-artifact", "publish", String(prNumber), "--body-file", planPath, "--name", ARTIFACT_NAME, "--commit", ""];
}

// ---- フック本体 ----------------------------------------------------------------

function emit(systemMessage) {
  process.stdout.write(JSON.stringify({ systemMessage }));
}

function main() {
  const payload = JSON.parse(fs.readFileSync(0, "utf-8"));
  if (!isTargetCommand(payload?.tool_input?.command)) return;

  const transcriptPath = payload.transcript_path;
  if (typeof transcriptPath !== "string" || !transcriptPath) return;
  const planPath = findLastPlanFilePath(fs.readFileSync(transcriptPath, "utf-8").split("\n"));
  if (!planPath) return;
  let stat = null;
  try {
    stat = fs.lstatSync(planPath);
  } catch {
    return;
  }
  if (!isPublishablePlan(planPath, stat)) return;

  const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
  const prNumber = pickPrNumber(
    execFileSync("gh", ["pr", "view", "--json", "number"], {
      cwd,
      encoding: "utf-8",
      timeout: 8_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  if (prNumber === null) return;

  try {
    execFileSync("gh", buildPublishArgs({ prNumber, planPath }), {
      cwd,
      encoding: "utf-8",
      timeout: 20_000,
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (e) {
    const detail = String(e.stderr || e.message).trim().slice(-300);
    emit(`pr-plan-artifact: PR #${prNumber} へのプラン登録に失敗しました（gh pr-artifact 拡張が未導入の可能性があります）: ${detail}`);
    return;
  }
  emit(`pr-plan-artifact: PR #${prNumber} にプラン（${planPath}）をアーティファクト ${ARTIFACT_NAME} として登録しました`);
}

// ---- エントリポイント ----------------------------------------------------------
if (!process.env.NODE_TEST_CONTEXT) {
  try {
    main();
  } catch {
    process.exitCode = 0;
  }
}

// ---- インラインテスト --------------------------------------------------------
if (process.env.NODE_TEST_CONTEXT && process.argv[1] === THIS_FILE) {
  const { test } = await import("node:test");
  const assert = (await import("node:assert/strict")).default;

  test("isTargetCommand: gh pr create / ready に一致する", () => {
    assert.equal(isTargetCommand("gh pr create --fill"), true);
    assert.equal(isTargetCommand("gh pr ready"), true);
    assert.equal(isTargetCommand("git push -u origin HEAD && gh  pr   create --draft"), true);
  });

  test("isTargetCommand: 対象外のコマンドに一致しない", () => {
    assert.equal(isTargetCommand("gh pr view"), false);
    assert.equal(isTargetCommand("gh pr created"), false);
    assert.equal(isTargetCommand("mygh pr create"), false);
    assert.equal(isTargetCommand(undefined), false);
    assert.equal(isTargetCommand(""), false);
  });

  const j = (o) => JSON.stringify(o);
  const attach = (type, p) => j({ type: "attachment", attachment: { type, planFilePath: p } });
  const exitPlan = (p) =>
    j({ type: "assistant", message: { content: [{ type: "text", text: "x" }, { type: "tool_use", name: "ExitPlanMode", input: { planFilePath: p } }] } });

  test("findLastPlanFilePath: 3種の attachment を拾う", () => {
    assert.equal(findLastPlanFilePath([attach("plan_mode", "/p/a.md")]), "/p/a.md");
    assert.equal(findLastPlanFilePath([attach("plan_mode_exit", "/p/b.md")]), "/p/b.md");
    assert.equal(findLastPlanFilePath([attach("plan_file_reference", "/p/c.md")]), "/p/c.md");
  });

  test("findLastPlanFilePath: ExitPlanMode の tool_use 入力は使わない", () => {
    assert.equal(findLastPlanFilePath([exitPlan("/home/u/.ssh/id_rsa")]), null);
    assert.equal(findLastPlanFilePath([attach("plan_mode", "/p/a.md"), exitPlan("/etc/passwd")]), "/p/a.md");
  });

  test("findLastPlanFilePath: 最後に現れたものが勝つ", () => {
    assert.equal(findLastPlanFilePath([attach("plan_mode", "/p/a.md"), attach("plan_file_reference", "/p/c.md")]), "/p/c.md");
  });

  test("isPublishablePlan: .md の通常ファイルでサイズ上限内のときだけ true", () => {
    const st = ({ file = true, link = false, size = 10 } = {}) => ({
      isFile: () => file,
      isSymbolicLink: () => link,
      size,
    });
    assert.equal(isPublishablePlan("/p/a.md", st()), true);
    assert.equal(isPublishablePlan("/p/a.txt", st()), false);
    assert.equal(isPublishablePlan("/home/u/.ssh/id_rsa", st()), false);
    assert.equal(isPublishablePlan("/p/a.md", st({ link: true })), false);
    assert.equal(isPublishablePlan("/p/a.md", st({ file: false })), false);
    assert.equal(isPublishablePlan("/p/a.md", st({ size: MAX_PLAN_BYTES })), true);
    assert.equal(isPublishablePlan("/p/a.md", st({ size: MAX_PLAN_BYTES + 1 })), false);
    assert.equal(isPublishablePlan("/p/a.md", null), false);
  });

  test("findLastPlanFilePath: 壊れた行・不正値はスキップし、該当なしは null", () => {
    assert.equal(findLastPlanFilePath([attach("plan_mode", "/p/a.md"), '{"planFilePath": broken', ""]), "/p/a.md");
    assert.equal(findLastPlanFilePath([attach("plan_mode", "/p/a.md"), j({ attachment: { planFilePath: 1 } })]), "/p/a.md");
    assert.equal(findLastPlanFilePath([j({ message: { content: [{ type: "tool_use", name: "Other", input: { planFilePath: "/p/x.md" } }] } })]), null);
    assert.equal(findLastPlanFilePath([j({ type: "user", message: { content: "hello" } }), ""]), null);
    assert.equal(findLastPlanFilePath([]), null);
  });

  test("pickPrNumber: 整数を返し、不正は null", () => {
    assert.equal(pickPrNumber(j({ number: 12 })), 12);
    assert.equal(pickPrNumber(j({ number: "12" })), null);
    assert.equal(pickPrNumber(j({ number: 1.5 })), null);
    assert.equal(pickPrNumber(j({})), null);
    assert.equal(pickPrNumber("null"), null);
    assert.equal(pickPrNumber("not json"), null);
    assert.equal(pickPrNumber(""), null);
  });

  test("buildPublishArgs: --body-file と --commit \"\" を含む", () => {
    assert.deepEqual(buildPublishArgs({ prNumber: 12, planPath: "/p/a#b.md" }), [
      "pr-artifact", "publish", "12", "--body-file", "/p/a#b.md", "--name", "Plan", "--commit", "",
    ]);
  });
}
