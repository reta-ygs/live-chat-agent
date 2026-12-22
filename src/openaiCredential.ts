import { readFile } from 'node:fs/promises';

export type ProviderCredential = string | (() => Promise<string>);

export function loadOpenAICredential(env: NodeJS.ProcessEnv): ProviderCredential | undefined {
  const apiKey = env.OPENAI_API_KEY?.trim();
  const providerId = env.OPENAI_IDENTITY_PROVIDER_ID?.trim();
  const accountId = env.OPENAI_SERVICE_ACCOUNT_ID?.trim();
  const tokenFile = env.OPENAI_IDENTITY_TOKEN_FILE?.trim();
  if (!providerId && !accountId && !tokenFile) return apiKey || undefined;
  if (!providerId || !accountId || !tokenFile || apiKey) {
    throw new Error('Set OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_IDENTITY_TOKEN_FILE together, without OPENAI_API_KEY.');
  }

  return async () => {
    try {
      const jwt = (await readFile(tokenFile, 'utf8')).trim();
      if (!jwt) throw new Error();
      const response = await fetch('https://auth.openai.com/oauth/token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
          identity_provider_id: providerId,
          service_account_id: accountId,
          subject_token: jwt,
        }),
      });
      if (!response.ok) throw new Error();
      const { access_token, expires_at } = await response.json();
      if (typeof access_token !== 'string' || !access_token.trim() ||
          !Number.isFinite(expires_at) || expires_at * 1000 <= Date.now()) {
        throw new Error();
      }
      return access_token;
    } catch {
      throw new Error('OpenAI workload identity token exchange failed.');
    }
  };
}
