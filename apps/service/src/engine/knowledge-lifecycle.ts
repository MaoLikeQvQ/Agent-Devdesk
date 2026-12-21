import type { KnowledgeMutation } from "@agent-devdesk/contracts/engine/knowledge.js";
import { AppError } from "./store.js";
import type { KnowledgeRow } from "./knowledge-types.js";

type Review = Extract<KnowledgeMutation, { action: "schedule" }> | { action: "verify" };

const invalid = (message: string) => new AppError(400, "KNOWLEDGE_REVIEW_INVALID", message);

// Pending also quarantines unsafe imports. A review must not release those.
export function awaitingReview(row: KnowledgeRow) {
  return row.status === "pending" && !!(row.reviewAt || row.expiresAt);
}

export function reviewKnowledge(row: KnowledgeRow, input: Review, now: string): KnowledgeRow {
  if (row.status !== "active" && !awaitingReview(row)) throw invalid("请先处理冲突或停用状态");
  const next = { ...row, version: row.version + 1 };
  if (input.action === "verify") {
    if (row.expiresAt && row.expiresAt <= now) throw invalid("已过期，请先重新设置有效期");
    next.status = "active";
    next.lastVerifiedAt = now;
    if (row.reviewAt && row.reviewAt <= now) delete next.reviewAt;
  } else {
    const future = (date: string | null) => {
      if (date === null) return undefined;
      const time = Date.parse(date);
      if (!Number.isFinite(time) || time <= Date.parse(now)) throw invalid("请选择未来的时间");
      return new Date(time).toISOString();
    };
    next.reviewAt = future(input.reviewAt);
    next.expiresAt = future(input.expiresAt);
    if (next.reviewAt && next.expiresAt && next.reviewAt >= next.expiresAt)
      throw invalid("复核时间须早于到期时间");
    // Extending a deadline does not certify that the information is current.
    if (awaitingReview(row) && !next.reviewAt && !next.expiresAt) next.reviewAt = now;
  }
  return next;
}
