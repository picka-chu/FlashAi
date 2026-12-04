/**
 * Probe every configured Gemini API key and print exactly which env var fails.
 *
 * Usage:
 *   npm run check:gemini
 *
 * Requires the same environment variables the server uses (dotenv/config).
 * A 403 "free tier is not available for this project" is a project-level
 * Google restriction: replace that key or enable billing on its project.
 */
import "dotenv/config";
import { getGeminiKeyStatus, probeGeminiKeys } from "../services/apiCacheService.js";

const results = await probeGeminiKeys();

console.log("\nGemini key health check");
console.log("=======================\n");

for (const result of results) {
  const verdict = result.ok ? "OK  " : "FAIL";
  const hint = result.freeTierUnavailable ? " [free tier unavailable]" : "";
  console.log(`${verdict}  Key ${result.index}  ${result.source}${hint}`);
  if (!result.ok) {
    const code = result.code ?? result.status ?? "unknown";
    console.log(`      ${code}: ${result.message}`);
  }
}

const status = getGeminiKeyStatus();
console.log(
  `\nSummary: ${results.filter((r) => r.ok).length}/${results.length} keys usable, ` +
    `${status.disabledKeys} disabled, ${status.availableKeys} available.`,
);

if (results.some((result) => !result.ok)) {
  process.exitCode = 1;
}
