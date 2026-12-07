#!/usr/bin/env node
/**
 * Set the private Delphi dashboard password.
 * Prompts on TTY (hidden input), hashes with bcrypt (cost 12), and writes
 * DELPHI_UI_PASSWORD_HASH='<hash>' to ~/.delphi.env (chmod 0600).
 * Prints NOTHING sensitive — only a confirmation line.
 *
 * Usage: node scripts/set-ui-password.mjs
 */
import bcrypt from "bcryptjs";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import readline from "node:readline";

const ENV_PATH = join(homedir(), ".delphi.env");

function promptHidden(query) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    // Never echo plaintext: readline routes ALL terminal output through
    // _writeToOutput — mute it, emit "*" only for single printable chars,
    // keep newlines so Enter still breaks the line. Ctrl+C -> SIGINT.
    rl.stdoutMuted = true;
    rl._writeToOutput = (s) => {
      if (!rl.stdoutMuted) {
        rl.output.write(s);
      } else if (s === "\r\n" || s === "\n" || s === "\r") {
        rl.output.write("\n");
      } else if (s.length === 1 && s >= " " && s !== "\x7f") {
        rl.output.write("*");
      }
      // everything else (prompts, escape seqs, backspace echo) — suppressed
    };
    process.stdout.write(query);
    rl.question("", (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main() {
  if (!process.stdin.isTTY) {
    console.error("Run interactively on a TTY (no piped input).");
    process.exit(1);
  }
  const pw = await promptHidden("New password: ");
  if (pw.length < 8) {
    console.error("Password must be at least 8 characters.");
    process.exit(1);
  }
  const pw2 = await promptHidden("Confirm password: ");
  if (pw !== pw2) {
    console.error("Passwords do not match.");
    process.exit(1);
  }
  const hash = bcrypt.hashSync(pw, 12);

  let lines = existsSync(ENV_PATH)
    ? readFileSync(ENV_PATH, "utf8").split(/\r?\n/)
    : [];
  const out = [];
  let replaced = false;
  for (const line of lines) {
    if (/^\s*DELPHI_UI_PASSWORD_HASH\s*=/.test(line)) {
      out.push(`DELPHI_UI_PASSWORD_HASH='${hash}'`);
      replaced = true;
    } else {
      out.push(line);
    }
  }
  if (!replaced) {
    if (out.length && out[out.length - 1] !== "") out.push("");
    out.push(`DELPHI_UI_PASSWORD_HASH='${hash}'`);
  }
  writeFileSync(ENV_PATH, out.join("\n"), { mode: 0o600 });
  try {
    chmodSync(ENV_PATH, 0o600);
  } catch {
    /* non-posix fs */
  }
  console.log("Password hash saved to ~/.delphi.env");

  try {
    execFileSync("pm2", ["restart", "cg-hackathon-ui", "--update-env"], {
      stdio: "ignore",
    });
    console.log("cg-hackathon-ui restarted.");
  } catch {
    /* pm2 absent locally — that's fine */
  }
}

main().catch((err) => {
  console.error("Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
