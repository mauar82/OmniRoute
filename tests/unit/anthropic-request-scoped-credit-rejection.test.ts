import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-anthropic-scoped-credit-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const auth = await import("../../src/sse/services/auth.ts");
const accountFallback = await import("../../open-sse/services/accountFallback.ts");
const { classifyProviderError, PROVIDER_ERROR_TYPES } =
  await import("../../open-sse/services/errorClassifier.ts");
const { isAnthropicRequestScopedCreditRejection } =
  await import("../../open-sse/services/accountFallback/anthropicScopedCredit.ts");

// Verbatim Anthropic body for a request the org's credits do not cover (e.g. Max-plan
// API credits + Claude Code traffic). The balance is untouched; other requests pass.
const ANTHROPIC_BODY = JSON.stringify({
  type: "error",
  error: {
    type: "invalid_request_error",
    message:
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
  },
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("predicate: only anthropic API-key 400 with Anthropic's wording", () => {
  assert.equal(isAnthropicRequestScopedCreditRejection("anthropic", 400, ANTHROPIC_BODY), true);
  assert.equal(isAnthropicRequestScopedCreditRejection("Anthropic", 400, ANTHROPIC_BODY), true);
  // Other status / provider / wording keep the existing account-wide semantics.
  assert.equal(isAnthropicRequestScopedCreditRejection("anthropic", 402, ANTHROPIC_BODY), false);
  assert.equal(isAnthropicRequestScopedCreditRejection("claude", 400, ANTHROPIC_BODY), false);
  assert.equal(isAnthropicRequestScopedCreditRejection("openrouter", 400, ANTHROPIC_BODY), false);
  assert.equal(
    isAnthropicRequestScopedCreditRejection("anthropic", 400, "insufficient_quota"),
    false
  );
  assert.equal(isAnthropicRequestScopedCreditRejection(null, 400, ANTHROPIC_BODY), false);
});

test("classifyProviderError: anthropic scoped credit 400 is not QUOTA_EXHAUSTED", () => {
  assert.equal(classifyProviderError(400, ANTHROPIC_BODY, "anthropic"), null);
  // Unchanged for other providers carrying the same signal.
  assert.equal(
    classifyProviderError(400, ANTHROPIC_BODY, "openai"),
    PROVIDER_ERROR_TYPES.QUOTA_EXHAUSTED
  );
});

test("checkFallbackError: anthropic scoped credit 400 falls back with no cooldown", () => {
  const result = accountFallback.checkFallbackError(
    400,
    ANTHROPIC_BODY,
    0,
    "claude-opus-5",
    "anthropic"
  );
  assert.equal(result.shouldFallback, true);
  assert.equal(result.cooldownMs, 0);
  assert.equal(result.creditsExhausted, undefined);
  assert.equal(result.skipProviderBreaker, true);
  assert.equal(result.reason, "request_scoped_credit_rejection");

  const other = accountFallback.checkFallbackError(400, ANTHROPIC_BODY, 0, "gpt-5", "openai");
  assert.equal(other.creditsExhausted, true, "non-anthropic providers keep account-level parking");
});

test("markAccountUnavailable: one scoped credit 400 does not park the only anthropic key", async () => {
  const conn = await providersDb.createProviderConnection({
    provider: "anthropic",
    authType: "apikey",
    apiKey: "sk-ant-test-funded",
    isActive: true,
    testStatus: "active",
  });

  const result = await auth.markAccountUnavailable(
    conn.id,
    400,
    ANTHROPIC_BODY,
    "anthropic",
    "claude-opus-5"
  );

  assert.equal(result.shouldFallback, true);
  assert.equal(result.cooldownMs, 0);
  const after = await providersDb.getProviderConnectionById(conn.id);
  assert.equal(after.testStatus, "active");
  assert.equal(after.rateLimitedUntil == null, true);
  assert.equal(accountFallback.getModelLockoutInfo("anthropic", conn.id, "claude-opus-5"), null);

  // The next request (any client, any model) must still get this key.
  const selected = await auth.getProviderCredentials("anthropic", null, null, "claude-opus-5");
  assert.ok(selected && !("allExpired" in selected) && !("allRateLimited" in selected));
  assert.equal(selected.connectionId, conn.id);
});
