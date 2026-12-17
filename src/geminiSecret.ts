import { GoogleAuth } from 'google-auth-library';

export async function loadRuntimeEnv(env = process.env) {
  const secret = env.GEMINI_SECRET_RESOURCE?.trim();
  if (!secret) return env;
  if (!/^projects\/[a-z0-9-]+\/secrets\/[a-zA-Z0-9_-]+$/.test(secret)) {
    throw new Error('Invalid GEMINI_SECRET_RESOURCE.');
  }
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  try {
    const token = await auth.getAccessToken();
    if (!token) throw new Error();
    const response = await fetch(
      `https://secretmanager.googleapis.com/v1/${secret}/versions/latest:access`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000), redirect: 'error' },
    );
    if (!response.ok) throw new Error();
    const body = await response.json() as { payload: { data: string } };
    const key = Buffer.from(body.payload.data, 'base64').toString('utf8').trim();
    if (!key) throw new Error();
    return { ...env, GEMINI_API_KEY: key };
  } catch {
    throw new Error('Cannot load Gemini credentials from Secret Manager.');
  }
}
