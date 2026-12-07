/**
 * clearStaleOnDeploy — run on the VPS BEFORE pm2 start on every deploy.
 *
 * - Preserves `submissions` and ALL `idempotency_key` values (asserts before/after).
 * - Stale queued candidates (queued_ready/queued_reserve) -> stale_deploy_cleared.
 * - All pending/held approvals -> expired_deploy; their Telegram cards are
 *   edited in place to "⌛ Expired (replaced by updated build)" with buttons
 *   removed so old cards can never double-fire after a redeploy.
 */
import { getConfig } from "../config/env.js";
import { getDb } from "../db/sqlite.js";
import { TelegramNotifier } from "../notify/telegram.js";

const cfg = getConfig();
const db = getDb();

const subsBefore = db.countSubmissionsAll();
const keysBefore = db.countIdempotencyKeys();

// 1. Stale queued candidates.
const cleared = db.clearStaleQueuedCandidates();

// 1b. Stale sniper rows — fresh build recomputes only upcoming releases.
const staleSnipes = db.clearReleaseCalendar();

// 2. Expire every pending/held approval + neutralize its Telegram card.
const telegram = new TelegramNotifier({
  botToken: cfg.telegramBotToken,
  getChatId: () => cfg.telegramChatId ?? db.getState("telegram_chat_id") ?? undefined,
});
const actives = db.getActiveApprovals(["pending", "held"]);
let edited = 0;
let expired4 = false;
for (const a of actives) {
  if (a.telegramMessageId) {
    const ok = await telegram
      .editMessageText(
        a.telegramMessageId,
        "⌛ Expired (replaced by updated build)",
        [],
      )
      .catch(() => false);
    if (ok) edited++;
  }
  db.setApprovalStatus(a.id, "expired_deploy");
  if (a.id === 4) expired4 = true;
}

// 3. Preservation asserts — submissions + idempotency keys untouched.
const subsAfter = db.countSubmissionsAll();
const keysAfter = db.countIdempotencyKeys();
if (subsAfter !== subsBefore || keysAfter !== keysBefore) {
  console.error(
    `FATAL: preservation check failed (submissions ${subsBefore}->${subsAfter}, keys ${keysBefore}->${keysAfter})`,
  );
  process.exit(1);
}

console.log(
  `[deploy-clean] stale_queued_cleared=${cleared} ` +
    `release_calendar_cleared=${staleSnipes} ` +
    `approvals_expired=${actives.length} telegram_cards_edited=${edited} ` +
    `approval_4_expired=${expired4} ` +
    `submissions_preserved=${subsAfter} idempotency_keys_preserved=${keysAfter}`,
);
db.close();
process.exit(0);
