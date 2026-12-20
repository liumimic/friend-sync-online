# FriendSync Online — Two-Player Real-Time Binary Quiz Contract

## Runtime Constraints
- Zero third-party npm dependencies (Node.js 20+ built-in `http`, `fs`, `path`, `crypto`, `url` only).
- `shared/questions.js` MUST use UMD/IIFE pattern attaching to `globalThis.FriendSyncBinaryData` AND `module.exports` so both browser `<script src="/shared/questions.js">` and Node `require('../shared/questions.js')` work cleanly.
- `server/server.js` serves both the JSON/SSE API under `/api/*` and static files from `public/` (plus `/shared/questions.js`). Listens on `process.env.PORT || 4174` and `process.env.HOST || '0.0.0.0'`.

## 1. `shared/questions.js` (`globalThis.FriendSyncBinaryData`)
Exports `{ DIMENSIONS, QUESTIONS, TIERS, DIMENSION_INSIGHTS }`:

### `DIMENSIONS` (6 items, same 6 dimensions)
- `gaming` (`游戏魂`, `🎮`, `#8065D6`)
- `food` (`干饭雷达`, `🍲`, `#E67956`)
- `anime` (`追番频道`, `🌸`, `#D75B94`)
- `daily` (`日常频率`, `🚲`, `#279C91`)
- `aesthetic` (`审美放映厅`, `🎞️`, `#527ED1`)
- `soul` (`灵魂默契`, `🌙`, `#BE882F`)

### `QUESTIONS` (48 items: 8 binary "This or That" questions per dimension)
Each item:
- `id`: `'b01'` .. `'b48'`
- `dim`: one of the 6 dimension ids
- `tier`: `1 | 2 | 3`
  - `tier === 1`: 3 per dim (18 total — Quick mode)
  - `tier <= 2`: 5 per dim (30 total — Standard mode)
  - `tier <= 3`: all 8 per dim (48 total — Full mode)
- `prompt`: crisp, punchy Chinese setup question (e.g. `'周五晚上开黑，只能选一种体验：'`)
- `options`: tuple of **exactly 2** objects `[optA, optB]`, each:
  - `label`: vivid short Chinese choice (4–18 chars)
  - `tag`: 2–4 char badge (e.g. `'硬核派'`, `'整活派'`)
  - `emoji`: 1 fitting emoji

### `TIERS` (6 tiers sorted descending by `minScore`, based on exact match percentage `0..100`)
`{ minScore, title, badge, subtitle, summary, advice }`

### `DIMENSION_INSIGHTS`
Keyed by dimension id: `{ high, mid, low }` (`high >= 75`, `mid >= 45`, `low < 45`).

## 2. Real-Time Room Engine (`server/room-store.js`) & HTTP/SSE Server (`server/server.js`)

### Room States
- `'waiting'`: Host created room, waiting for guest to join (or host can add a simulated bot friend via `/api/rooms/:id/add-bot` for solo preview!).
- `'playing'`: Both players are answering simultaneously.
- `'finished'`: Both players finished all questions; full compatibility report is computed and frozen.

### Pace Modes
- `'sync'` (default — 逐题同步模式): Both players answer `currentIndex` simultaneously.
  - While only 1 player has answered `currentIndex`, the other player's chosen option is **hidden** (`partnerAnsweredCurrent: true`, option value is `null` — anti-peek!).
  - As soon as BOTH players answer `currentIndex`, `currentRevealed` becomes `true` and both choices + `isSame` are broadcast via SSE!
  - Either player calls `POST /api/rooms/:id/next` to advance `currentIndex` (or finish if on last question).
- `'free'` (自由畅答模式): Both players answer all questions at their own pace simultaneously; each sees the partner's live answered count (`partnerAnsweredCount`) without seeing partner's answers until BOTH finish all questions, at which point room transitions to `'finished'` and reveals the full report!

### REST + SSE Endpoints
All JSON responses have `{ ok: true, ... }` or `{ ok: false, error: string }` with proper HTTP status codes (`200`, `201`, `400`, `401`, `403`, `404`, `409`).

1. `POST /api/rooms`
   - Body: `{ name: string, avatar: number, pace?: 'sync' | 'free', countMode?: 'quick' | 'standard' | 'full', dims?: string[] }`
   - Creates room with 6-char uppercase alphanumeric `roomId` (excluding ambiguous `0/O/1/I`).
   - Returns `{ ok: true, roomId, playerId: 'host', token, state }`.
2. `POST /api/rooms/:roomId/join`
   - Body: `{ name: string, avatar: number }`
   - Joins as `'guest'` if room is `'waiting'`. Transitions room to `'playing'` and broadcasts SSE `state` to host.
   - Returns `{ ok: true, roomId, playerId: 'guest', token, state }`.
3. `POST /api/rooms/:roomId/add-bot`
   - Auth: `x-player-token` (host only, while `'waiting'`).
   - Adds a simulated AI friend (`阿梨 · 陪测搭子`) who automatically answers each question after ~700–1200ms so a solo user can test the real-time 2-player flow!
   - Returns `{ ok: true, state }`.
4. `GET /api/rooms/:roomId/state`
   - Auth: `x-player-token` or `?token=...`.
   - Returns `{ ok: true, state }` tailored to that player's view (respecting anti-peek rules!).
5. `GET /api/rooms/:roomId/events?token=...`
   - SSE stream (`text/event-stream`). Sends initial `event: state\ndata: <json>\n\n`, then pushes every state update in real time, plus `: ping\n\n` heartbeat every 20s.
6. `POST /api/rooms/:roomId/answer`
   - Auth: `x-player-token`.
   - Body: `{ questionIndex: number, choice: 0 | 1 }`.
   - Records answer for that player (validates bounds; in `'sync'` mode only allows `questionIndex === currentIndex` and rejects changing after reveal).
   - Broadcasts updated per-player view via SSE.
   - Returns `{ ok: true, state }`.
7. `POST /api/rooms/:roomId/next`
   - Auth: `x-player-token`.
   - In `'sync'` mode when `currentRevealed === true`, advances `currentIndex` (or transitions to `'finished'` and builds `report` if on last question) and broadcasts via SSE.
   - Returns `{ ok: true, state }`.
8. `POST /api/rooms/:roomId/rematch`
   - Auth: `x-player-token` (when `'finished'`).
   - Resets answers, optionally re-selects questions, sets status back to `'playing'`, and broadcasts via SSE so both players immediately start a new round in the same room!
   - Returns `{ ok: true, state }`.
9. `GET /api/health`
   - Returns `{ ok: true, activeRooms: number }`.

### Player-Scoped `state` View Shape
```json
{
  "roomId": "A7K9M2",
  "status": "waiting | playing | finished",
  "pace": "sync | free",
  "countMode": "quick | standard | full",
  "questionIds": ["b01", "..."],
  "totalQuestions": 30,
  "currentIndex": 0,
  "currentRevealed": false,
  "me": { "role": "host | guest", "name": "...", "avatar": 0, "answeredCount": 0, "answers": [0, null, ...] },
  "partner": null | {
    "role": "guest | host",
    "name": "...",
    "avatar": 1,
    "isBot": false,
    "online": true,
    "answeredCount": 0,
    "answeredCurrent": false,
    "currentChoice": null | 0 | 1
  },
  "report": null | {
    "sameCount": 22,
    "totalQuestions": 30,
    "overallScore": 73,
    "tier": { "minScore": 65, "title": "...", "badge": "...", "subtitle": "...", "summary": "...", "advice": "..." },
    "dimensions": [
      { "id": "gaming", "name": "游戏魂", "icon": "🎮", "color": "#8065D6", "sameCount": 4, "totalCount": 5, "score": 80, "level": "high", "insight": "..." }
    ],
    "strongestDim": { ... },
    "weakestDim": { ... },
    "sameHighlights": [ /* up to 4 items */ ],
    "diffHighlights": [ /* up to 4 items */ ],
    "details": [
      { "questionId": "b01", "dim": "gaming", "dimName": "游戏魂", "dimIcon": "🎮", "prompt": "...", "hostChoice": 0, "guestChoice": 1, "hostOption": {...}, "guestOption": {...}, "isSame": false }
    ],
    "narrative": "...",
    "shareText": "..."
  }
}
```
Note on `partner.currentChoice`: in `'sync'` mode, MUST be `null` until `currentRevealed === true` (strict anti-peek)!
