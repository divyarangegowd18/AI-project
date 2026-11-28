# AgriGuard — Crop Health Tech

AgriGuard is a crop-health dashboard. The Scan Crop page now identifies the crop from the photo, so users no longer need to choose a crop manually. Disease diagnosis is integrated with Google Gemini through a small Node.js/Express backend; the API key stays on the server and is not exposed in the browser.

## Requirements
- Node.js 20 or newer
- A Gemini API key from https://aistudio.google.com/app/apikey
- Internet connection for AI diagnosis

## Run locally
1. Open a terminal in the `server` folder.
2. Install the backend packages:
   ```bash
   npm install
   ```
3. Copy `.env.example` to `.env` and paste your API key into `GEMINI_API_KEY`.
4. Start the app:
   ```bash
   npm start
   ```
5. Open **http://localhost:5000** in your browser. Use the page served by the Node server, not by opening `agriguard.html` directly or using a static-file preview, because `/api/diagnose` needs the backend.

## API
- `GET /api/health` — server health check
- `POST /api/diagnose` — accepts a base64 image and the app's crop/disease reference lists, then returns crop identification, likely diagnosis, confidence, treatment and prevention guidance.

## Notes
- Keep `server/.env` private; do not commit or share it.
- AI crop-health output is an aid, not a laboratory diagnosis. Confirm uncertain cases with a local agricultural extension officer/KVK before applying chemicals. Always follow locally registered product labels.
