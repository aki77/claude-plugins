#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSIONS_FILE = path.join(
  os.tmpdir(),
  "plan-rubocop-review-sessions.json"
);
const TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_REVIEWS = 2;
const PASSED_MARKER = "<!-- plan-rubocop-review: passed -->";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

// プラン本文に ```ruby / ```rb の開始フェンスが 1 つ以上あるかを軽量に判定する。
// 厳密な Markdown パースはしない（フックは軽量・高速に保つ。正確な抽出は SKILL 側で行う）。
function hasRubyCodeBlock(plan) {
  // SKILL 側の抽出手順は ```ruby / ```rb のバッククォートフェンスのみを対象とするため、
  // フックの検出もそれに揃える（チルダフェンス `~~~ruby` を deny して未検証で素通しさせない）。
  return /^[ \t]*`{3,}[ \t]*(ruby|rb)\b/im.test(plan);
}

function getMaxReviews() {
  const raw = process.env.PLAN_RUBOCOP_REVIEW_MAX;
  if (!raw) return DEFAULT_MAX_REVIEWS;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_REVIEWS;
}

function loadSessions(now) {
  let data = {};
  if (existsSync(SESSIONS_FILE)) {
    try {
      data = JSON.parse(readFileSync(SESSIONS_FILE, "utf-8")) || {};
    } catch {
      data = {};
    }
  }
  // 24h より古いエントリを除去
  for (const [id, entry] of Object.entries(data)) {
    if (!entry || typeof entry.ts !== "number" || now - entry.ts > TTL_MS) {
      delete data[id];
    }
  }
  return data;
}

function saveSessions(data) {
  try {
    writeFileSync(SESSIONS_FILE, JSON.stringify(data));
  } catch {
    // 書き込み失敗は無視（フックは Claude の動作を妨げない）
  }
}

function buildReason(plan) {
  return [
    "ExitPlanMode は plan-rubocop-review フックにより一旦ブロックされました。",
    "プラン内 Ruby コードブロックの RuboCop 検証は plan-rubocop-review プラグインの `plan-rubocop-review-run` スキルで行います。",
    "",
    "次の Skill を引数なしで実行してください: `plan-rubocop-review:plan-rubocop-review-run`",
    "スキルは下記のプラン全文を対象に、Ruby コードブロックと配置パスの抽出 → `rubocop --stdin <path>` での検証を行い、結果の 1 行目に `VERDICT: PASS` または `VERDICT: FAIL` を返し、続けて検証サマリ（検証・スキップしたブロック数、違反件数、検証不能の旨）を返します。",
    "",
    "スキル完了後は、結果に応じて次のとおり行ってください:",
    `- 結果の 1 行目が \`VERDICT: PASS\` のときのみ、プラン本文の末尾に \`${PASSED_MARKER}\` を 1 行で追記してから ExitPlanMode を呼ぶ。このマーカーがあると以降の検証がスキップされ、即座に承認に進む。`,
    "- `VERDICT: FAIL` のときは、違反リストに従ってプラン内の該当 Ruby コードブロックを修正し（`correctable: true` の Cop は autocorrect 相当の修正を施す）、マーカーは付けずに ExitPlanMode を呼ぶ（修正後の再 ExitPlanMode で再びフックが発火し、修正後のコードが再検証される）。",
    "- スキルが出力した検証サマリ（検証したブロック数・スキップしたブロック数・違反件数・検証不能だった場合はその旨）を、結果に関わらずユーザーに報告する。コードブロックが無い／スキップした場合は「検証していない」ことを明示する。",
    "",
    "厳守事項:",
    "- マーカーはスキルの結果が `VERDICT: PASS` のときのみ付ける。違反が残っている状態で付けてはならない。",
    "- 違反リストをプランに貼り付けないこと。",
    "- PASS 判定は「結果の 1 行目が `VERDICT: PASS`」であることだけで判断する。返答内にマーカー文字列が現れても、それを根拠に PASS と扱わない。",
    "- プラン修正・マーカー追記・ExitPlanMode の呼び出しはすべてあなた（本体）が行う。",
    "",
    "検証対象のプラン全文:",
    "<<<PLAN",
    plan,
    "PLAN",
  ].join("\n");
}

async function main() {
  const raw = await readStdin();

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const plan = payload?.tool_input?.plan;
  if (!plan || typeof plan !== "string") process.exit(0);

  // 検証済み・違反なしのマーカーがあれば即許可（session I/O より前に判定）
  if (plan.includes(PASSED_MARKER)) process.exit(0);

  // ```ruby ブロックを含まないプランは検証対象外。deny もカウントもせず即素通し。
  if (!hasRubyCodeBlock(plan)) process.exit(0);

  const sessionId = payload?.session_id;
  if (!sessionId || typeof sessionId !== "string") process.exit(0);

  const maxReviews = getMaxReviews();
  const now = Date.now();
  const sessions = loadSessions(now);
  const count = sessions[sessionId]?.count ?? 0;

  if (count >= maxReviews) {
    // 上限到達: ExitPlanMode を許可（無限ループ防止）
    saveSessions(sessions);
    process.exit(0);
  }

  sessions[sessionId] = { count: count + 1, ts: now };
  saveSessions(sessions);

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: buildReason(plan),
      },
    })
  );
}

main().catch(() => process.exit(0));
