# DrainWatch — Municipal Drainage Control Center

```
drainwatch/
├── frontend/          index.html · style.css · script.js   (the UI)
└── backend/           server.js · package.json             (API + live updates + storage)
```

## Run
**Windows:** double-click `start.bat` (needs Node.js from https://nodejs.org). Keep the black window open while using the app.

**Any system:**
```
cd backend
node server.js          # Node 18+, no npm install needed
```
Open http://localhost:3000. On first run the **Register** screen appears: create your account (the first one becomes the administrator), then **log in** with it.

## Troubleshooting: "register / login not working"
1. The backend must be running: `cd backend && node server.js` (leave that terminal open).
2. Open **http://localhost:3000** in the browser. Opening `index.html` by double-click or from Live Server
   also works now, but only while the backend is running on port 3000. If it is not, the login screen
   shows: "Cannot reach the DrainWatch server…".
3. Backend on another host/port? Add `<script>window.DRAINWATCH_API = "http://HOST:PORT"</script>`
   above `<script src="script.js">` in `frontend/index.html` (and set `CORS_ORIGIN` on the server if the
   page is served from a non-localhost address).
4. Port 3000 busy? Start with `PORT=4000 node server.js` and open http://localhost:4000.

## Settings (environment variables)
| Variable | Purpose | Default |
|---|---|---|
| PORT / HOST | listen address | 3000 / 0.0.0.0 |
| ALLOW_REGISTRATION=off | close public sign-up after your team has registered | on |
| ADMIN_EMAIL + ADMIN_PASSWORD | optional: pre-create / reset an admin account | none |
| INGEST_KEY | API key for real sensors | random, saved in data.json |
| DATA_FILE | persisted data | backend/data.json |
| FRONTEND_DIR | UI folder | ../frontend |
| CORS_ORIGIN | allow one specific web origin to call the API (localhost is allowed by default) | — |
| AUTO_SIM=off | disable automatic demo drift | on |

## API
Public: `GET /api/health`, `POST /api/register`, `POST /api/login`, `POST /api/ingest` (x-api-key header)
Bearer token: `GET /api/state`, `GET /api/me`, `GET /api/events` (live stream),
`POST /api/locations/:id/simulate`, `GET /api/locations/:id/report.csv`,
`POST /api/alerts/:id/ack`, `DELETE /api/alerts/:id`, `PUT /api/settings`

## Connecting a real sensor
```
curl -X POST http://SERVER:3000/api/ingest \
  -H "x-api-key: <key printed at startup>" -H "Content-Type: application/json" \
  -d '{"sensor":"SENSOR-001","distance":0.85,"battery":91,"signal":80}'
```
`distance` = metres from the ultrasonic sensor to the water (or send `level` 0-100).
