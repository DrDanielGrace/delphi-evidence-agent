import { getConfig } from "./config/env.js";
import { getDb } from "./db/sqlite.js";
import { DelphiEvidenceClient } from "./delphi/client.js";
import { GeminiClient } from "./llm/gemini.js";
import { DeepSeekClient } from "./llm/deepseek.js";
import { ProviderRouter } from "./llm/providerRouter.js";
import { acquireLiveLock } from "./utils/lockfile.js";
import { handleApprovalCallback } from "./pipeline/approval.js";
import { handleDashCallback, uiV2Enabled } from "./notify/uiV2.js";
import { buildAlertEmbed, DiscordNotifier } from "./notify/discord.js";
import {
  formatAlertHtml,
  formatBudgetWarnHtml,
  formatStatusHtml,
  formatTopHtml,
  TelegramNotifier,
} from "./notify/telegram.js";
import { startScheduler, type SchedulerDeps } from "./scheduler.js";
import { closeWarmBrowser } from "./sources/playwrightFetch.js";
import { fetchLeaderboard } from "./delphi/leaderboard.js";
import { DEEPSEEK_HARD_CAP_USD, DEEPSEEK_WARN_USD } from "./config/scoring.js";

function main(): void {
  const cfg = getConfig();
  const db = getDb(`${cfg.dataDir}/delphi.sqlite`);

  // Single live instance: refuse to start when another live miner owns the
  // lock (stale locks from dead PIDs are reclaimed automatically).
  const liveLock = cfg.dryRun ? null : acquireLiveLock(`${cfg.dataDir}/live.lock`);

  if (!cfg.delphiApiAccessKey) {
    console.error("DELPHI_API_ACCESS_KEY is not configured — cannot start.");
    process.exit(1);
  }

  const delphi = new DelphiEvidenceClient(cfg);
  const gemini = new GeminiClient(cfg, db);
  const discord = new DiscordNotifier({
    webhookUrl: cfg.discordWebhookUrl,
    onMessageId: (rowId, messageId) => db.setDiscordMessageId(rowId, messageId),
  });
  const telegram = new TelegramNotifier({
    botToken: cfg.telegramBotToken,
    getChatId: () => cfg.telegramChatId ?? db.getState("telegram_chat_id") ?? undefined,
    setChatId: (id) => db.setState("telegram_chat_id", id),
    onCommand: async (cmd) => {
      switch (cmd) {
        case "/status": {
          const s = db.dailyStats();
          return formatStatusHtml({
            paused: db.getState("paused") === "1",
            submissions: s.submissionsToday,
            judged: db.judgedCount(),
            earnedUsd: s.earnedTotalUsd,
            tavilyUsed: db.tavilyCountToday(),
            deepseekUsd: db.deepseekSpendUsd(),
          });
        }
        case "/pause":
          db.setState("paused", "1");
          return "⏸ Paused. /resume to continue.";
        case "/resume":
          db.setState("paused", "0");
          db.setState("auto_submit_paused", "0");
          db.setState("consecutive_zero_pay", "0");
          return "▶️ Resumed — pause flags and $0 streak cleared.";
        case "/approve_on":
          db.setState("approval_mode", "1");
          return "✋ Approval mode ON — every submit waits for a Telegram tap.";
        case "/approve_off":
          db.setState("approval_mode", "0");
          return "▶️ Approval mode OFF — auto-submit resumes (quality gates still apply).";
        case "/top": {
          const lb = await fetchLeaderboard(db, cfg).catch(() => null);
          if (!lb) return "Leaderboard unavailable.";
          return formatTopHtml({
            top5: lb.top5.map((t) => ({
              rank: t.rank,
              label: t.label,
              wallet: t.wallet,
              usd: Number(t.confirmedValue) / 1e6,
            })),
            ourRank: lb.ourEntry?.rank ?? null,
            ourUsd: lb.ourEntry ? Number(lb.ourEntry.confirmedValue) / 1e6 : 0,
            gapToFirstUsd: lb.gapToFirstUsd,
            gapToThirdUsd: lb.gapToThirdUsd,
          });
        }
        default:
          return undefined;
      }
    },
    onCallback: async (data) => {
      if (uiV2Enabled() && data.startsWith("dash:")) {
        await handleDashCallback(db, telegram, data);
        return;
      }
      await handleApprovalCallback(deps, data);
    },
  });

  const deepseek = new DeepSeekClient(cfg, db, {
    onBudgetWarn: (spend) => {
      const detail = `DeepSeek spend $${spend.toFixed(2)} — approaching $${DEEPSEEK_HARD_CAP_USD.toFixed(2)} hard cap`;
      void discord
        .postAlert(buildAlertEmbed("DeepSeek budget warning", detail))
        .catch(() => false);
      void telegram
        .sendUrgent(
          formatBudgetWarnHtml({
            service: "DeepSeek",
            used: `$${spend.toFixed(2)}`,
            cap: `$${DEEPSEEK_HARD_CAP_USD.toFixed(2)}`,
          }),
        )
        .catch(() => false);
    },
  });
  void DEEPSEEK_WARN_USD;

  const router = new ProviderRouter(cfg, db, {
    deepseek,
    // SubQ billing-guard / >2h pause alerts -> Telegram.
    onTelegramAlert: (msg) => void telegram.sendUrgent(msg).catch(() => false),
  });

  const deps: SchedulerDeps = {
    cfg,
    db,
    delphi,
    gemini,
    deepseek,
    router,
    discord,
    telegram,
  };

  // Crash alerts — fire an instant red alert before dying.
  const crashAlert = async (kind: string, err: unknown) => {
    const detail = `${kind}: ${err instanceof Error ? (err.stack ?? err.message).slice(0, 800) : String(err).slice(0, 800)}`;
    await Promise.race([
      Promise.allSettled([
        discord.postAlert(buildAlertEmbed("Miner crash", detail)),
        telegram.sendUrgent(formatAlertHtml({ title: "Miner crash", detail })),
      ]),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  };
  process.on("uncaughtException", (err) => {
    void crashAlert("uncaughtException", err).finally(() => process.exit(1));
  });
  process.on("unhandledRejection", (reason) => {
    void crashAlert("unhandledRejection", reason).finally(() => process.exit(1));
  });

  const stopScheduler = startScheduler(deps);
  const stopPolling = telegram.enabled || cfg.telegramBotToken
    ? telegram.startPolling(db)
    : () => {};

  console.log(
    `[${new Date().toISOString()}] CG Research miner started ` +
      `(agent=${cfg.agentId}, dryRun=${cfg.dryRun})`,
  );

  const shutdown = () => {
    stopScheduler();
    stopPolling();
    void closeWarmBrowser().finally(() => {
      liveLock?.release();
      db.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
