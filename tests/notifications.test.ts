import { describe, expect, it } from "vitest";
import {
  buildAlertEmbed,
  buildDailyReportEmbed,
  buildSubmissionEmbed,
  COLORS,
  DiscordNotifier,
  formatWat,
  renderBar,
} from "../src/notify/discord.js";
import {
  escHtml,
  formatPaidHtml,
  formatTopHtml,
  TelegramNotifier,
} from "../src/notify/telegram.js";

describe("formatWat / renderBar", () => {
  it("formats UTC+1 WAT time", () => {
    const d = new Date(Date.UTC(2026, 11, 5, 18, 30)); // 18:30 UTC = 19:30 WAT
    expect(formatWat(d)).toBe("Dec 05, 19:30 WAT");
  });

  it("renders progress bars", () => {
    expect(renderBar(7, 10)).toBe("███████░░░");
    expect(renderBar(0, 10)).toBe("░░░░░░░░░░");
    expect(renderBar(45, 150)).toBe("███░░░░░░░");
  });
});

describe("buildSubmissionEmbed", () => {
  const base = {
    question: "Will the Hofu marathon winner finish under 2:08:30?",
    marketUrl: "https://delphi.fyi/market/abc",
    direction: "yes",
    score: { overall: 8.5, novelty: 8, relevance: 9, sourceStrength: 9 },
  };

  it("is yellow while pending/judging", () => {
    const e = buildSubmissionEmbed({ ...base, state: { kind: "judging" } });
    expect(e.color).toBe(COLORS.yellow);
    expect(e.author?.name).toContain("PENDING");
    expect(e.title).toBe(base.question);
    expect(e.url).toBe(base.marketUrl);
  });

  it("is green when accepted with bounty", () => {
    const e = buildSubmissionEmbed({
      ...base,
      verdict: "paid",
      earnedUsd: 3.4,
      settlementUpToUsd: 8.2,
      state: { kind: "accepted", bountyUsd: 3.4 },
    });
    expect(e.color).toBe(COLORS.green);
    expect(e.author?.name).toContain("PAID");
    const earned = e.fields?.find((f) => f.name === "Earned");
    expect(earned?.value).toContain("$3.40");
    expect(earned?.value).toContain("$8.20");
  });

  it("is grey for $0 below-minimum accepted", () => {
    const e = buildSubmissionEmbed({
      ...base,
      state: { kind: "accepted", bountyUsd: 0, zeroPayReason: "below_minimum" },
    });
    expect(e.color).toBe(COLORS.grey);
    expect(e.author?.name).toContain("$0");
  });

  it("is red for rejected/strike", () => {
    const e = buildSubmissionEmbed({ ...base, state: { kind: "rejected" } });
    expect(e.color).toBe(COLORS.red);
    expect(e.author?.name).toContain("REJECTED");
  });

  it("truncates long questions to 140 chars", () => {
    const e = buildSubmissionEmbed({
      ...base,
      question: "q".repeat(300),
      state: { kind: "queued" },
    });
    expect(e.title!.length).toBeLessThanOrEqual(140);
  });

  it("includes score and WAT footer", () => {
    const e = buildSubmissionEmbed({ ...base, state: { kind: "queued" } });
    const score = e.fields?.find((f) => f.name === "Our Score");
    expect(score?.value).toBe("8.5/10 (N:8 R:9 S:9)");
    expect(e.footer?.text).toMatch(/^CG Research · \d{4}-\d{2}-\d{2} \d{2}:\d{2} WAT$/);
  });
});

describe("buildDailyReportEmbed / buildAlertEmbed", () => {
  it("renders leaderboard, qualification, earnings, budgets", () => {
    const e = buildDailyReportEmbed({
      rank: 42,
      rankDelta: 12,
      ourUsd: 14.2,
      top1: { label: "Tictac", usd: 41.5 },
      top3: { label: "Halfnat", usd: 17.73 },
      judgedCount: 7,
      judgedMarkets: 3,
      qualifyMinJudged: 10,
      qualifyMinMarkets: 3,
      earnedTodayUsd: 6.8,
      earnedTotalUsd: 14.2,
      judgementEarnedUsd: 9.1,
      settlementEarnedUsd: 5.1,
      tavilyUsed: 45,
      tavilyCap: 150,
      deepseekSpendUsd: 0.42,
      deepseekCapUsd: 2.0,
    });
    expect(e.color).toBe(COLORS.blue);
    expect(e.title).toContain("Daily Report");
    const lb = e.fields?.find((f) => f.name.includes("Leaderboard"));
    expect(lb?.value).toContain("#42");
    expect(lb?.value).toContain("▲12");
    expect(lb?.value).toContain("gap $27.30");
    expect(lb?.value).toContain("gap $3.53");
    const qual = e.fields?.find((f) => f.name.includes("Qualification"));
    expect(qual?.value).toContain("███████░░░ 7/10");
    const budgets = e.fields?.find((f) => f.name.includes("Budgets"));
    expect(budgets?.value).toContain("45/150");
    expect(budgets?.value).toContain("$0.42/$2.00");
  });

  it("alert embed is red with 🚨 title", () => {
    const e = buildAlertEmbed("Budget cap", "DeepSeek at $1.50");
    expect(e.color).toBe(COLORS.red);
    expect(e.title).toBe("🚨 Budget cap");
  });
});

describe("DiscordNotifier", () => {
  const webhook = "https://discord.com/api/webhooks/1/token";

  function mockFetch() {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fn = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: "msg-42" }), { status: 200 });
    }) as typeof fetch;
    return { calls, fn };
  }

  it("posts with ?wait=true and captures message id", async () => {
    const { calls, fn } = mockFetch();
    let saved: string | undefined;
    const n = new DiscordNotifier({
      webhookUrl: webhook,
      fetchFn: fn,
      onMessageId: (_row, id) => (saved = id),
    });
    const embed = buildSubmissionEmbed({
      question: "q",
      marketUrl: "https://delphi.fyi/m/1",
      state: { kind: "queued" },
    });
    const id = await n.postSubmissionCard(embed, { submissionRowId: 7, urgent: true });
    expect(id).toBe("msg-42");
    expect(saved).toBe("msg-42");
    expect(calls[0].url).toBe(`${webhook}?wait=true`);
    const body = JSON.parse(calls[0].init?.body as string);
    expect(body.username).toBe("CG Research · Delphi Miner");
    expect(body.allowed_mentions.parse).toEqual([]);
  });

  it("PATCHes in place at /messages/{id}", async () => {
    const { calls, fn } = mockFetch();
    const n = new DiscordNotifier({ webhookUrl: webhook, fetchFn: fn });
    const ok = await n.updateSubmissionCard(
      "msg-42",
      buildAlertEmbed("x", "y"),
    );
    expect(ok).toBe(true);
    expect(calls[0].url).toBe(`${webhook}/messages/msg-42`);
    expect(calls[0].init?.method).toBe("PATCH");
  });

  it("throttles non-urgent posts to 1 per 10 min but alerts bypass", async () => {
    const { calls, fn } = mockFetch();
    let now = 1_000_000;
    const n = new DiscordNotifier({ webhookUrl: webhook, fetchFn: fn, now: () => now });
    const e = buildSubmissionEmbed({ question: "q", marketUrl: "u", state: { kind: "queued" } });
    expect(await n.postSubmissionCard(e)).toBe("msg-42");
    now += 60_000;
    expect(await n.postSubmissionCard(e)).toBeNull(); // throttled
    expect(await n.postAlert(buildAlertEmbed("a", "b"))).toBe(true); // instant
    now += 10 * 60 * 1000;
    expect(await n.postSubmissionCard(e)).toBe("msg-42");
    expect(calls.length).toBe(3); // throttled post never reached the webhook
  });
});

describe("telegram formatting", () => {
  it("escapes HTML entities", () => {
    expect(escHtml("a<b>&\"c\"")).toBe("a&lt;b&gt;&amp;\"c\"");
  });

  it("formatPaidHtml uses 🟢 and escapes question", () => {
    const h = formatPaidHtml({
      question: "Will <b>X</b> win?",
      marketUrl: "https://delphi.fyi/m/1",
      direction: "yes",
      bountyUsd: 3.4,
    });
    expect(h).toContain("🟢");
    expect(h).toContain("PAID $3.40");
    expect(h).toContain("Will &lt;b&gt;X&lt;/b&gt; win?");
    expect(h).not.toContain("<b>X</b> win?"); // question escaped
  });

  it("formatTopHtml lists top5 + CG Research gaps", () => {
    const h = formatTopHtml({
      top5: [
        { rank: 1, label: "Tictac", wallet: "0x1", usd: 41.5 },
        { rank: 2, label: "O", wallet: "0x2", usd: 30 },
        { rank: 3, label: "Halfnat", wallet: "0x3", usd: 17.73 },
        { rank: 4, label: "X", wallet: "0x4", usd: 15 },
        { rank: 5, label: "CG", wallet: "0x5", usd: 14.2 },
      ],
      ourRank: 5,
      ourUsd: 14.2,
      gapToFirstUsd: 27.3,
      gapToThirdUsd: 3.53,
    });
    expect(h).toContain("#1 Tictac — $41.50");
    expect(h).toContain("#5");
    expect(h).toContain("gap #3 $3.53");
    expect(h).toContain("gap #1 $27.30");
  });
});

describe("TelegramNotifier batching", () => {
  it("batches non-urgent into 1 message per 10 min; urgent instant", async () => {
    const calls: { url: string; body: string }[] = [];
    const fn = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body as string });
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    }) as typeof fetch;
    let now = 1_000_000;
    const tg = new TelegramNotifier({
      botToken: "test-token",
      getChatId: () => "123",
      fetchFn: fn,
      now: () => now,
    });
    tg.queueNonUrgent("msg-a");
    tg.queueNonUrgent("msg-b");
    expect(await tg.flushBatch()).toBe(true);
    expect(calls.length).toBe(1);
    const sent = JSON.parse(calls[0].body);
    expect(sent.text).toContain("msg-a");
    expect(sent.text).toContain("msg-b");
    expect(sent.parse_mode).toBe("HTML");
    expect(sent.link_preview_options.is_disabled).toBe(true);

    // second batch inside the window does not send
    tg.queueNonUrgent("msg-c");
    now += 60_000;
    expect(await tg.flushBatch()).toBe(false);
    expect(calls.length).toBe(1);

    // urgent bypasses
    expect(await tg.sendUrgent("urgent!")).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[0].url).toContain("/bot");
    expect(calls[0].url).toContain("sendMessage");
  });
});
