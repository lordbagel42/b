// Fireworks' prompt cache lives on the replica that served the request, so a conversation only hits
// it when its turns keep landing on that replica. Vercel AI Gateway already gets eve's
// providerOptions.gateway.sessionId (the conversation's gen_ai.conversation.id) and pins the
// provider with it, and forwards it to Fireworks as an x-session-affinity header, but the ultrafast
// path still reports cachedInputTokens 0 on a 65k-token prompt
// (gen_01M9F5QNT8RQR4W2JVAK9TWNCX) while DeepSeek caches on the same conversation
// (gen_01M9F5PMD00RKWTDKB91YCZDG0: 66,176 of 66,593). Fireworks' preferred routing key is the
// `prompt_cache_key` request field, which AI Gateway does not set, so pass the same
// per-conversation value in the body too. B_FIREWORKS_CACHE_KEY=0 leaves it out.
export function fireworksCacheProviderOptions(
  session: { id: string; parent?: { rootSessionId: string } } | undefined,
  env: Record<string, string | undefined> = process.env,
): { fireworks: { prompt_cache_key: string } } | undefined {
  if (env.B_FIREWORKS_CACHE_KEY === "0") return undefined;
  if (!session) return undefined;
  const key = session.parent?.rootSessionId ?? session.id;
  if (!key) return undefined;
  return { fireworks: { prompt_cache_key: key } };
}
