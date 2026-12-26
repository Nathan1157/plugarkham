# PlugDJ Remake — Arkham room (custom, 1:1 to old plug.dj)

Nathan's call (Dec 25, 2026): build it custom, as close to 1:1 to old plug.dj's
look and style as possible — NOT an üWave retheme.

## Architecture (why it's split)
- **Frontend (GitHub Pages + Nathan's domain):** static room page — stage, dance
  floor, chat panel, vote bar, DJ queue button. Free HTTPS, custom domain via CNAME.
- **Backend (Nathan's DigitalOcean droplet, next to the Wildcard bot):** small
  Node + WebSocket server holding the DJ queue, the shared play-clock, votes and
  chat. GitHub Pages is static-only, so the sync brain cannot live there.
  Point a subdomain (e.g. api.<domain>) at the droplet.
- **Music:** every browser loads the YouTube/SoundCloud embed itself; the server
  only syncs "play video X at second Y" — no audio is ever hosted (same model
  as the original plug.dj).

## Old plug.dj layout being matched (from the original UI)
- Dark theme, purple accent (#ac76ff family), top header bar with room name.
- Center stage: video screen with progress bar + elapsed/total under it.
- Avatars on a dance floor in front of the stage, bobbing/dancing while music plays.
- Vote buttons bottom-left of the room: Woot (green) / Grab (purple) / Meh (red).
- Right sidebar with tabs: Chat / Users / Wait List / Playlists.
- Bottom bar: Join DJ Queue button, active playlist, volume control.
- Points/levels/avatars unlocks = later phase.

## Reference screenshot (Nathan, Dec 25, 2026 — plug.dj's final day, 9/28/2015)
Room "[EDM] Approaching Nirvana" (host Eastwoot), DJ Leo Verto playing
Savant - How I Roll. Details v0.1 got wrong, corrected in v0.2:
- Header is a thin bar: room name + "hosted by" (small, under) at left, current
  song + "current dj" centered, remaining time + volume % + user/waitlist counts right.
- The room scene is a themed illustrated backdrop (this room: desert night —
  starfield, moon, cacti, pyramid, and a giant pink/black/white radial FAN
  behind the screen). Backdrops are per-room themes.
- Avatars are chibi characters clustered center-floor with NO name labels;
  the DJ stands at a turntable deck in front of the crowd.
- Vote bar is a single segmented Woot (green) / Grab (purple) / Meh (red)
  strip with the count under each label, bottom-center-right; the Join Wait
  List button (dark, blue icon block) sits bottom-center-left.
- Chat rows: small avatar, username + timestamp on one line, message under it;
  toolbar + a pinned room message sit above the chat; input reads
  "Click here to join the conversation".
- Footer bar: purple menu button, active playlist name (green check), the
  up-next song, and small icons (social, avatar, store, profile, gear) right.

## Status
- v0.4 LIVE BUILD (Dec 25, Nathan approved): real backend in `server/server.js`
  (Node + WebSocket), kept SEPARATE from the static frontend as instructed.
  - **Accounts:** register/login (scrypt-hashed passwords, JSON store in
    `server/data/users.json`). Usernames 3–20 chars, passwords 6+.
  - **Host is a separate account:** seeded from env `PLUG_HOST_USER` /
    `PLUG_HOST_PASS` on first boot, role `host`, name reserved — the public
    can never register it. Host powers: skip any song anytime. Regular users
    can skip only their own song. Enough Mehs (half the room, min 3) skip too.
  - **Avatar customization:** Customize button → skin tones, hair style
    (flat/spiky/long/animal ears/hoodie), hair color, outfit, pants — live
    preview, saved to the account, shown on the floor, at the decks, in chat.
  - **Live room:** real wait list (join → your set song plays when your turn
    comes; set song by pasting a YouTube link — a hidden probe player reads
    the real title/duration), shared play clock with drift re-sync, real
    Woot/Grab/Meh, real chat. DJ leaves mid-song → next in queue.
  - **Verified end-to-end locally (Dec 25):** register/login, Host-name
    reservation, avatar save, two clients in room, song start on queue join,
    vote counting, host skip. Test accounts wiped after the run.
  - **To deploy:** (1) run `server/` on the DigitalOcean droplet
    (`PLUG_HOST_PASS=<real password> node server.js`, ideally behind a
    subdomain + HTTPS/WSS via a reverse proxy), (2) set `SERVER` at the top
    of `index.html` to that origin, (3) push the frontend to GitHub Pages
    and point Nathan's domain at it.
- v0.3: avatars are now real animated characters (Nathan's call, Dec 25) —
  procedurally built SVG chibi figures (skin/hair/outfit variants, hair styles
  incl. animal-ear and hood costumes), each dancing on its own phase: body bob +
  sway, swinging arms, tilting head. DJ wears a white animal-hood costume at the
  decks, like the screenshot. Still a static mock — no live sync yet.
- v0.2: static prototype rebuilt from Nathan's reference screenshot — look &
  layout only. Votes, wait list and chat work locally as a mock; no live sync yet.
- v0.1: first layout pass (superseded — wrong header, wrong vote-bar placement,
  named avatars, plain gradient background).
- Phase 2: WebSocket backend (queue rotation, sync clock, real chat/votes).
- Phase 3: playlists (YouTube/SoundCloud links), user names, moderation basics.
- Phase 4: GitHub Pages deploy + Nathan's domain pointed at it; backend subdomain.

## Notes
- The Arkham remake group (mostly old Arkham staff) has no original server files —
  closed lead for file recovery, but they're the natural first room community.
