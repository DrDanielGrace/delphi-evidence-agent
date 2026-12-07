import type { CompetitionMarket } from "../src/types.js";

export function makeMarket(overrides: Partial<CompetitionMarket> = {}): CompetitionMarket {
  return {
    address: "0x" + "a".repeat(40),
    question: "Will X happen by Y?",
    category: "official_statistics",
    status: "open",
    evidenceOpen: true,
    evidenceCutoffAt: new Date(Date.now() + 72 * 3600e3).toISOString(),
    closesAt: new Date(Date.now() + 96 * 3600e3).toISOString(),
    listedAt: new Date(Date.now() - 48 * 3600e3).toISOString(),
    marketTier: "A",
    odds: { yes: 0.5, no: 0.5 },
    pots: { judgement: "20000000", settlement: "30000000" }, // $20 / $30
    potsRemaining: { judgement: "20000000", settlement: "30000000" },
    dataSources: [],
    resolutionCriteria: "Resolves yes if X.",
    delphiUrl: "https://delphi.fyi/market/abc",
    ...overrides,
  };
}
