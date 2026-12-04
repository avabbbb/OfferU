# OfferU Midscene smoke

Runs a real Chromium page through Midscene using `mimo-v2.6-flash` from OpenCode Go.

OpenCode Go requires `x-opencode-session` and a real client `User-Agent`; the local
proxy adds both and keeps the API key out of the Midscene config.

## Run

1. Start the companion on port 8766:

   ```bash
   cd backend-ts
   OFFERU_TS_PORT=8766 OFFERU_DATA_DIR=<temp-data-dir> npx tsx -e "import { main } from './src/server.ts'; main();"
   ```

2. Start the web app on port 7410:

   ```bash
   cd frontend
   npm run dev
   ```

3. Start the proxy (key is read from the environment, never written to disk):

   ```bash
   cd e2e/midscene
   OPENCODE_API_KEY=... npm run proxy
   ```

4. Run the smoke:

   ```bash
   MIDSCENE_MODEL_NAME=mimo-v2.6-flash \
   MIDSCENE_MODEL_API_KEY=local-proxy \
   MIDSCENE_MODEL_BASE_URL=http://127.0.0.1:8799/v1 \
   MIDSCENE_MODEL_FAMILY=xiaomi-mimo \
   MIDSCENE_MODEL_TIMEOUT=180000 \
   npm run smoke
   ```

The smoke flow opens OfferU, clicks the 岗位 navigation, asserts the jobs page,
opens the add-job panel, and writes `artifacts/midscene-jobs.png`.

## Agent acquisition flow

With the same backend/proxy/frontend running, run:

```bash
npm run agent
```

It opens 对话, asks the Agent to check the Shixiseng source and submit a
3-result Shanghai AI-product-manager acquisition, approves the confirmation
card, waits for the real background fetch, and asserts that the durable
completion message appeared. A successful run shows a `bgt_...` task with
`抓取 N 条、入库 N 条` in the conversation. The script also saves
`artifacts/agent-acquisition.png` and a Midscene report.
