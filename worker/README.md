# CutLab Worker (also your free AI for other apps)

A small Cloudflare Worker that keeps your API keys off the CutLab page and runs the clip analysis on free services only:

1. **Google Gemini (free tier)** looks at frames from across the whole video *and hears the audio*.
2. **Cloudflare Workers AI (free 10,000 neurons a day)** takes over if Gemini's free daily limit is used up. It reads the Whisper transcript and a contact sheet of frames.

No credit card is involved anywhere, so nothing can bill you.

## Set it up (about 10 minutes, all in the browser)

1. **Get a free Gemini key.** Go to <https://aistudio.google.com/apikey>, sign in, click *Create API key*. Do **not** add a billing account to that project; without one it stays on the free tier.
2. **Get a free Groq key** (for the transcript, if you don't already have one): <https://console.groq.com/keys>.
3. **Create the Worker.** In the Cloudflare dashboard: *Workers & Pages → Create → Create Worker*, name it `cutlab`, then *Deploy*. Click *Edit code*, delete what's there, paste in all of `worker.js` from this folder, and click *Deploy*.
4. **Add the Workers AI binding.** Worker → *Settings → Bindings → Add → Workers AI*, variable name `AI`.
5. **Add the keys as secrets.** Worker → *Settings → Variables and Secrets → Add*: type **Secret**, name `GEMINI_KEY`, paste the Gemini key. Do the same for `GROQ_KEY`.
6. **Allow your sites.** Add a plain-text variable `ALLOWED_ORIGINS` with the value
   `https://swowanders.github.io,https://www.swow.ca,https://localhost,app://local`
   (the last two are the Android and Windows apps).
7. Copy the Worker's address (it looks like `https://cutlab.YOUR-NAME.workers.dev`), open CutLab → *Analyze*, paste it into **CutLab Worker URL**, and tap **Test**.

Prefer the command line? From this folder: `npx wrangler deploy`, then `npx wrangler secret put GEMINI_KEY` and `npx wrangler secret put GROQ_KEY`.

## Using it from your other apps

The Worker also has a general **/chat** endpoint for free text AI. The Loom and the COVID-19 Research Hub use it: paste this Worker's address into their "Free AI" box. It tries Gemini's free tier first (Flash, then Flash-Lite), then Workers AI (Gemma 4, then Llama 3.3) when Gemini's daily limit is used up. `CHAT_DAILY_CALLS` (default 300, needs the `LIMITS` KV binding to be exact) keeps those apps inside the free neurons.

If you set up the Worker before 8 December 2026, paste the new `worker.js` into it again so it has /chat.

## Notes

- Google may use what you send on the free tier to improve its products. Don't analyze anything private.
- Free Gemini limits are per day and reset at midnight Pacific time. When they run out, CutLab switches to Workers AI by itself and the result card says which engine was used.
- Optional: bind a KV namespace as `LIMITS` to make the daily Workers AI cap (`WORKERS_AI_DAILY_CALLS`, default 40) exact.
