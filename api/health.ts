// Diagnostics. Open this in a browser to check the proxy is alive and its
// environment variables are set. It reports only WHETHER each variable exists,
// never its value — so this is safe to leave public.

export const config = { runtime: 'edge' };

export default async function handler(): Promise<Response> {
  const body = {
    ok: true,
    service: 'abhl-bot-proxy',
    env: {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY ? 'set' : 'MISSING',
      SARVAM_API_KEY: process.env.SARVAM_API_KEY ? 'set' : 'MISSING',
      GROQ_API_KEY: process.env.GROQ_API_KEY ? 'set' : 'MISSING',
      CEREBRAS_API_KEY: process.env.CEREBRAS_API_KEY ? 'set' : 'MISSING',
      MISTRAL_API_KEY: process.env.MISTRAL_API_KEY ? 'set' : 'MISSING',
      GMAIL_CLIENT_ID: process.env.GMAIL_CLIENT_ID ? 'set' : 'MISSING',
      GMAIL_CLIENT_SECRET: process.env.GMAIL_CLIENT_SECRET ? 'set' : 'MISSING',
      GMAIL_REFRESH_TOKEN: process.env.GMAIL_REFRESH_TOKEN ? 'set' : 'MISSING',
      MAIL_KEY: process.env.MAIL_KEY ? 'set' : 'not set (office mail store off)',
      GMAIL_PUSH_TOPIC: process.env.GMAIL_PUSH_TOPIC ?? 'not set (push off, app polls)',
      GMAIL_PUSH_SECRET: process.env.GMAIL_PUSH_SECRET ? 'set' : 'not set (push off)',
      FIREBASE_SA_KEY: process.env.FIREBASE_SA_KEY ? 'set' : 'not set (push off)',
      TALLY_SIGNING_SECRET: process.env.TALLY_SIGNING_SECRET ? 'set' : 'not set (hiring off)',
      HIRING_SECRET: process.env.HIRING_SECRET ? 'set' : 'not set (hiring off)',
      HIRING_LIVE: process.env.HIRING_LIVE === 'true' ? 'true (mails candidates)' : `false (mails go to ${process.env.HIRING_TEST_TO ? 'HIRING_TEST_TO' : 'nobody — HIRING_TEST_TO missing'})`,
      FIREBASE_PROJECT_IDS: process.env.FIREBASE_PROJECT_IDS ?? 'MISSING',
      ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS ?? 'MISSING',
    },
  };
  return new Response(JSON.stringify(body, null, 2), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
