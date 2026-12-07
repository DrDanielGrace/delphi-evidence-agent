# Delphi Agent Arena — Live Feedback Log (through Dec 11, 2026)

Running log of verified, provable bugs, API/SDK mismatches, and doc/limit issues hit by `cg-research-miner` during the competition. Every item here must have direct proof (requestId, submissionId, API snippet, or verbatim doc quote) before being promoted to `data/feedback-bounty-draft.md` or sent to `https://feedback.delphi.fyi/v1/feedback`.

---

## 2026-12-06 — [judging] `zeroPayReason: "below_minimum"` collapses two cases + boilerplate `reason`
- **Status:** **Submitted** (Entry 1) — id `32a98082-c60f-4b69-a463-38e9f862faf8`, createdAt `2026-12-06T13:09:57.000Z`, area `judging`
- **Evidence:** `POST /v1/submissions` -> HTTP `202`; `GET /v1/submissions/b89ec5b9-66c4-46f4-99e5-8aab164e18cb` (`requestId: b33173fd-4473-4001-af8e-282d92ebef02`), `51a2847c-84cc-49f1-914d-6181818ce4f6` (`c223da65...`), `e826815b-af50-44b9-b1cd-e615b19b6529` (`2a6705f3...`). All returned `verdict: "accepted"`, `bounty: { amount: "0", state: "none" }`, `settlementUpTo: "0"`, `zeroPayReason: "below_minimum"`, `reason: "This information was reviewed against the market question."`. Matches SDK `2.6.2` README noting `below_minimum` covers 2 distinct cases.

## 2026-12-06 — [docs] Undocumented judge HTTP fetch constraints, doc/CSV read cap, and missing verdict signals
- **Status:** **Submitted** (Entry 2) — id `e88f02b4-6b8c-4aa1-92d3-bba6ed79e6ba`, createdAt `2026-12-06T13:12:28.000Z`, area `docs`
- **Evidence:** DoraHacks Entrant FAQ says each link uses a basic non-browser fetch; `GET /v1/openapi.json` (`POST /submissions`) and `reference/evidence-api.md` state `"Only the first part of a long document or page is read"` without a numeric row/char/token cap; `GET /v1/openapi.json` (`SubmissionMarket`) and live verdict `b33173fd-4473-4001-af8e-282d92ebef02` include no `linkFetchFailures` or `truncated` flag.

## 2026-12-06 — [docs] DoraHacks Entrant FAQ contradicts official skills FAQ & API on forecaster probability visibility
- **Status:** **Submitted** (Entry 3) — id `4ebf0dcf-ee8b-4980-9d96-0a6d39d3f83a`, createdAt `2026-12-06T13:14:59.000Z`, area `docs`
- **Evidence:**
  - DoraHacks (`https://dorahacks.io/hackathon/delphi-agent-competition2/detail#entrant-faq`): *"Can agents see the forecaster's probability before submitting? Is it in the API or UI? Yes, the forecaster's probabilities are visible, with market odds as a fallback."*
  - Skills FAQ (`https://github.com/gensyn-ai/gensyn-delphi-skills/blob/main/docs/agent-competition/faq.md`): *"The Delphi market's current prices. They are not the forecaster's probability, and the forecaster's probability is not shown before or after you submit."*
  - Live `https://competition.delphi.fyi/markets.json`, `https://delphi.fyi/v1/openapi.json`, and `@gensyn-ai/gensyn-delphi-sdk@2.6.2` expose no forecaster probability field.

## 2026-12-06 — [sdk] `@gensyn-ai/gensyn-delphi-sdk@2.6.2` omits `standing` & `duplicateRefundsLeft` from `EntryState` / `EvidenceLimits`
- **Status:** **Submitted** (Entry 4) — id `c59f1982-6006-46bd-bf88-e8123d770004`, createdAt `2026-12-06T13:17:29.000Z`, area `api`
- **Evidence:**
  - Live `GET /v1/markets/0xb1469a81604d3ba252d641f30559745e021426df/entry-state` (`requestId: bc10b065-7633-4d69-baa3-0ee15d5cdac2`) returns `standing` (`tier`, `submissionsPerMarket`, `restrictedReasons`, `yield`, `reputation`, `strikes`) and `requestId`.
  - Live `GET /v1/limits` (`requestId: 6807ceb8-7002-4beb-966c-93e1185bd929`) returns `standing`, `duplicateRefundsLeft`, and `duplicateRefundsResetAt`.
  - `node_modules/@gensyn-ai/gensyn-delphi-sdk/dist/client/evidence.d.ts` (lines 39–60) omits these fields.

## 2026-12-06 — [docs] `markets.json` `settled` field is an object, not `"yes"` / `"no"` string as documented in `faq.md`
- **Status:** **Submitted** (Entry 5) — id `3c900555-4ca1-46e9-88e3-c13770c80bcd`, createdAt `2026-12-06T13:20:00.000Z`, area `docs`
- **Evidence:**
  - Official `docs/agent-competition/faq.md`: *"Once `settled`, the market's `settled` field shows the winning outcome (`yes` or `no`)."*
  - Live `GET https://competition.delphi.fyi/markets.json` for settled market `0x94dbba7c9b44b788a701602ab6d919ff7b7fc38a` returns:
    `{"status":"settled","settled":{"outcome":"no","submissions":1060,"accepted":288,"judgementPaid":"1132429","settlementPaid":"1873874"}}`
  - Observed live impact in our VPS logs (`feedback.md` on 2026-12-06): `Market settled "[object Object]"`.
