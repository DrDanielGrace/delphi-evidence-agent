# Delphi Evidence Agent | The next meeting

**136 meetings. Nine holds with an explicit call for a change. Four times, the next meeting went that way.**

Delphi is an existing research agent. This new read-only mode uses SubQ Savant 1.4 to distinguish an immediate rate preference by a committee member from a forecast, general discussion or change that actually passed. It links each hold to the next listed meeting, then checks the supporting text. A sequence is not a prediction.

![Explore 17 years of decisions](delphi-timeline.png)

**Try in under a minute:** Download [the standalone page](index.html) using GitHub's Download raw file button, then open it in your browser. No API key, install or sign-in. Choose September 2016, then July 2025. Try **Check the sources** and **Historical parallels**. The page contains saved AI analysis and reviewer evidence, not a live request. The linked Federal Reserve records need internet access.

## What did a million tokens buy?

- **Discovery.** In one request Savant read 7,281 paragraphs (1,044,558 input tokens) spanning 2009–2025. It found the nine reference cases, including calls for hikes followed by holds. The search comparison used the same question, model and settings with two keyword-ranked paragraphs per meeting (51,034 tokens). Both matched 9/9 with no extra cases. Search was sufficient for this particular lookup.
- **Source check.** Right answer, wrong paragraph: for the July 2025 case the full run pointed to September P36, a discussion of risks. P44 states the cut. The original model citations and independent reviewer excerpts are both available in [the captured comparison](delphi-history.json). Citation quality is not included in the 9/9 score.
- **Discovery beyond those search results.** In a separate 1,044,679-input-token request, Savant compared similar economic conditions across years with different follow-up decisions. [Three comparisons](delphi-pairs.json) passed exact text checks for nine excerpts. All nine are outside the first search selection. This is not a search defeat: the original search targeted decisions, not economic parallels. No new search was run for this follow-up. Similarities are interpretations, not causes.

![Historical parallels from the original minutes](delphi-parallels.png)

## Reproduce

Node 20+ from the repo root. The offline commands never start the live agent or read your production database.

```bash
npm ci --ignore-scripts
npm run history
node scripts/render-history.mjs
```

`npm run history -- --check` downloads missing minutes and checks input hashes, reference excerpts, citation locations and scores. It does not authenticate the API, guarantee semantic accuracy or prove that no other case exists. To repeat the model requests, set `SUBQ_API_KEY` privately, check rates and quota, and use a fresh clone. The commands below overwrite local snapshots. `--full`, `--search` and `--explore` each make one model request. Large calls may take minutes; responses can vary.

```bash
npm run history -- --archive
npm run history -- --full
npm run history -- --search
npm run history -- --pack
npm run history -- --explore
npm run history -- --quotes
node scripts/render-history.mjs
```

## Method and limits

The [research command](src/cli/history.ts) uses the existing [Delphi SubQ client](src/llm/subq.ts) with an explicit archive option so normal calls keep their existing limits. It reads each meeting from the financial-markets review (or staff economic review) up to but not including the voting roster. Paragraph numbers are local to these sections. The date list covers eight published sets of minutes per year, not all intermeeting actions. The historical reference was coded from the minutes before the paired model calls, not supplied to the model during scoring. A match requires date, preferred direction and next decision; duplicate or incorrect rows count as extras. The reference is a project review, not an external gold standard.

Search used BM25 (keyword ranking), one top paragraph per query per date without replacement, with separate preference and decision queries. Both arms use Savant 1.4 at low reasoning effort, one run each. The follow-up explicitly supplies the reviewed cases, checks excerpts within the same meeting and rejects unverifiable pairs. This is a historical case study, not investment advice. Source: [Board of Governors of the Federal Reserve System](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm); no endorsement implied.

## Earlier pilot | 16 meetings

Did holding interest rates mean nobody at the Federal Reserve wanted a cut? Delphi checks the difference between what policymakers discussed and what the committee actually decided.

This is a new read-only research command built on Delphi's existing `SubQClient`. It passes the policy discussions from 16 Federal Reserve meetings in 2024 and 2025 to SubQ Savant 1.4 together. Savant links each decision to the arguments made at that meeting, distinguishing immediate support for a cut from forecasts of future cuts. The command checks citations against the original paragraphs. A citation match checks the text, not the interpretation.

![Delphi contrasts two of the ten holds](delphi-demo.png)

**[Saved AI output and supporting paragraphs](delphi-corpus.json)** · **[Offline command output](delphi-replay.png)**

One request, 106,146 input tokens, 817 paragraphs. Savant classified six cuts and ten holds. Among the holds it found eight without explicit support for an immediate cut, one with openness and one with an explicit preference. The [July 2024 minutes](https://www.federalreserve.gov/monetarypolicy/fomcminutes20240731.htm) describe openness. In [July 2025](https://www.federalreserve.gov/monetarypolicy/fomcminutes20250730.htm), two members explicitly preferred a cut. Both decisions were holds.

### What the evidence supports

- Every meeting is considered under one definition, not just the two July examples. The input includes each paragraph from the financial markets review through the committee statement, excluding voting rosters and later material. Paragraph numbers refer to these extracted sections. Savant selects paragraph numbers; Delphi retrieves the source text and rejects missing references or oversized inputs. These are 32 citation slots, not necessarily 32 different paragraphs.
- **Reviewer correction:** the saved AI text says “no one preferred” for January and June 2024 and March and June 2025. The record only supports “no explicit preference found.” The terminal uses that narrower wording. The JSON preserves the original language for inspection.
- **Search sanity check:** after seeing the result, searching the 817 paragraphs for the exact phrase `preferred to lower the target range` found three: July, October and December 2025. Only July was a hold; the other two were cuts. Search can find the headline counterexample. It does not establish what happened across every hold. This is not a benchmark against another model, and we do not claim retrieval cannot match it.

### Sources and credits

Historical minutes: [Board of Governors of the Federal Reserve System](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm), [reuse terms](https://www.federalreserve.gov/disclaimer.htm). No endorsement implied. AI analysis: SubQ Savant 1.4. This command reuses Delphi's existing client, Node.js, TypeScript and tsx. See [dependencies](package.json) and [locked versions and licenses](package-lock.json). No new runtime packages were added.

## Replay or run live

- Node 20+, `npm ci --ignore-scripts`.
- `npm run corpus` shows the saved result without a key.
- `npm run corpus -- --live` downloads the official minutes and sends one request using `SUBQ_API_KEY` set privately in your shell. Check provider pricing first.

This command does not start the scheduler, place trades, use the production database or submit notes. Source: [Federal Reserve FOMC minutes](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm). Historical research only, not financial advice.
