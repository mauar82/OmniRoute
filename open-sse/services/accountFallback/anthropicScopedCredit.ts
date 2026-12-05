/**
 * Anthropic API-key "credit balance is too low" is a PER-REQUEST billing verdict,
 * not proof that the key's organization is out of money.
 *
 * An Anthropic organization can hold credits that only pay for some kinds of
 * request. The monthly API credits bundled with Claude Max / Ultra / Team plans
 * cover the Claude API, Agent SDK, Managed Agents and the Console playground but
 * explicitly NOT Claude Code traffic
 * (https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers).
 * When an org holding only those credits sends a request they do not cover,
 * Anthropic answers
 *
 *   400 invalid_request_error
 *   "Your credit balance is too low to access the Anthropic API. Please go to
 *    Plans & Billing to upgrade or purchase credits."
 *
 * while the balance is untouched. Measured on one install (2026-12-05): with the
 * same key, a plain request returned 200, the same request carrying a Claude
 * Code system prompt returned the 400 above, and the following plain request
 * would have returned 200 again — but OmniRoute had already parked the only
 * `anthropic` connection as `credits_exhausted` on that single response, so every
 * later request from every client (OpenCode, scripts, combos falling back from
 * the `claude` subscription) was short-circuited with
 * "[anthropic] All 1 connection(s) credits exhausted" for minutes at a time.
 *
 * The response text cannot tell this case apart from a genuinely empty balance.
 * Treating it as request-scoped is the safe side: a truly empty org just keeps
 * failing fast with the same 400 (and combos still fall back per request),
 * whereas treating a request-scoped verdict as account-wide takes a healthy,
 * funded key out of rotation for everyone.
 */
const ANTHROPIC_SCOPED_CREDIT_PATTERN = /credit balance is too low to access the anthropic api/i;

export function isAnthropicApiKeyProvider(provider?: string | null): boolean {
  return String(provider || "").toLowerCase() === "anthropic";
}

export function isAnthropicRequestScopedCreditRejection(
  provider: string | null | undefined,
  status: number,
  errorText: unknown
): boolean {
  if (status !== 400 || !isAnthropicApiKeyProvider(provider)) return false;
  return ANTHROPIC_SCOPED_CREDIT_PATTERN.test(String(errorText ?? ""));
}
