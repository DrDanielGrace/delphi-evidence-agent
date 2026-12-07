import { getConfig } from "../config/env.js";
import { DelphiEvidenceClient } from "../delphi/client.js";

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const cfg = getConfig();
  const client = new DelphiEvidenceClient(cfg);

  if (cmd === "check") {
    const res = await client.getTerms();
    const t = res.data;
    console.log(`Terms version: ${t.version}`);
    console.log(`Terms URL: ${t.url}`);
    console.log(`Accepted at: ${t.acceptedAt ?? "(not accepted)"}`);
    process.exit(t.acceptedAt ? 0 : 2);
  }

  if (cmd === "accept") {
    const terms = await client.getTerms();
    if (terms.data.acceptedAt) {
      console.log(`Already accepted version ${terms.data.version} at ${terms.data.acceptedAt}`);
      return;
    }
    const res = await client.acceptTerms(terms.data.version);
    console.log(`Accepted version ${res.data.version} at ${res.data.acceptedAt}`);
    return;
  }

  console.error("Usage: tsx src/cli/terms.ts <check|accept>");
  process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
