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
