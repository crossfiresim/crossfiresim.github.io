# AI proxy setup (one time, free)

The page never contains an API key. It calls this Worker, which holds the keys.

## Providers (all optional except one)
- **Cloudflare Workers AI** — built in, free daily allowance, no key. Always on.
- **Groq** (recommended, free, no card): https://console.groq.com/keys
- Optional: Gemini (`GEMINI_API_KEY`), paid Anthropic (`ANTHROPIC_API_KEY`) or OpenAI (`OPENAI_API_KEY`).

Preference: Groq answers first (gpt-oss-120b for cases / Varsity / feedback, Llama 3.3 70B
for fast turns and scoring); if it is rate-limited, Cloudflare Workers AI answers.

## Deploy
```
npx wrangler login
npx wrangler secret put GROQ_API_KEY     # skip if you have no Groq key; Workers AI still works
npx wrangler deploy
```
Copy the printed URL (`https://crossfire-ai.<you>.workers.dev`) into `WORKER_URL`
near the top of the `<script>` in `../index.html`. Edit `ALLOWED_ORIGINS` in
`wrangler.toml` if your site is not at `https://neildipankar-ship-it.github.io`.

Free limits are shared by all users, and the Origin check is not real authentication,
so keep an eye on usage. Add `ANTHROPIC_API_KEY` later for Claude on the strong route.

## Access control (Turnstile + sessions + quotas)
Visitors pass a Cloudflare Turnstile check once; the Worker then issues a 3-hour signed
session token. `/chat` needs that token. Limits (Durable Object): 250 AI calls per session,
4000 per day site-wide, 1000 calls and 40 new sessions per IP (/64 for IPv6) per day. Change them with
`SESSION_CAP`, `DAILY_CAP`, `IP_CALLS`, `IP_SESSIONS` in `wrangler.toml` [vars]. Every prompt is also
prefixed with a debate-only rule, and response sizes are capped per route.

One-time setup:
1. Cloudflare dashboard → **Turnstile** → Add widget. Hostname: your site
   (e.g. `neildipankar-ship-it.github.io`). Copy the **Site Key** into `TURNSTILE_SITEKEY`
   in `../index.html`, and run `npx.cmd wrangler secret put TURNSTILE_SECRET` with the **Secret Key**.
2. `npx.cmd wrangler deploy`, then publish the page.

Local testing: put `TURNSTILE_SECRET=1x0000000000000000000000000000000AA` and
`ALLOWED_ORIGINS=http://localhost:8000` in `worker/.dev.vars` (gitignored) and use the test site key
`1x00000000000000000000AA` in the page.
