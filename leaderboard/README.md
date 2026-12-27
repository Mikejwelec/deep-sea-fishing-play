# Fish-off board

This folder is the online leaderboard for the fishing game's daily challenge.
It is a tiny program (a "Worker") that runs on Cloudflare's free plan and keeps
scores in a small Cloudflare database (called "D1"). The game itself stays on
GitHub Pages. The game only talks to this service to send a score and to read
the day's top 50.

You do not need this folder for the game to run. Without it, the game simply
has no shared leaderboard.

## What is stored

For each player, once per day, one row with:

- a random device id (32 random letters and digits made by the game, not linked to a person)
- three name numbers (the game turns them into words like "Salty Cod 482")
- a two letter country code (worked out by Cloudflare, "XX" if unknown)
- best score and the weight that came with it
- the day (UTC date)
- how many times that device submitted that day
- two timestamps (first submit, and when the best score was set)

What is NOT stored: no IP address, no email, no account, no password, no free
text. Because names are only numbers, nobody can type a rude name.

Rows older than 60 days are deleted automatically every night.

There is also a short "banned" list that holds only device ids you chose to ban.

## Put it live (about 10 minutes, free)

You need: a free Cloudflare account (https://dash.cloudflare.com/sign-up) and
Node.js installed on your computer (https://nodejs.org, pick the LTS version).

1. Open a terminal (Mac: Terminal, Windows: PowerShell) and go into this folder:

   ```
   cd deep-sea-fishing-play/leaderboard
   ```

2. Install the tools (only needed once):

   ```
   npm install
   ```

3. Log in to Cloudflare. A browser window opens. Click "Allow".

   ```
   npx wrangler login
   ```

4. Put it live:

   ```
   npm run deploy
   ```

   This does two things: it uploads the Worker (and creates the database for
   you the first time), then it creates the tables in the database. If it asks
   a yes/no question, answer yes. The very first time, Cloudflare may also ask
   you to pick a free "workers.dev" name for your account. Any name is fine.

5. Near the end of the output you will see an address like

   ```
   https://fish-off-board.YOUR-NAME.workers.dev
   ```

   That is your leaderboard address. Open it in a browser. You should see
   `{"ok":true,"service":"fish-off board"}`.

6. Paste that address into the game. Open `index.html` (one folder up), find
   the line with `DC_API` and put the address between the quotes, with no
   slash at the end:

   ```
   const DC_API = "https://fish-off-board.YOUR-NAME.workers.dev";
   ```

   Save, commit and push as usual. Done.

Note: step 4 writes the new database id into `wrangler.jsonc`. That is normal.
Keep that change (commit it) so later deploys keep using the same database.

### If step 4 fails

- An error that mentions "ratelimits" or "rate limit": open `wrangler.jsonc`,
  delete the whole `"ratelimits": [ ... ],` block, save, and run
  `npm run deploy` again. The leaderboard works without it. You only lose the
  extra per-network speed limit.
- The upload worked but the table step failed: run this on its own, then you are done:

  ```
  npx wrangler d1 migrations apply DB --remote
  ```

### Other route: the "Deploy to Cloudflare" button

Cloudflare also has a one click button that needs no terminal. It works for a
subfolder like this one, but only when the GitHub repository is public and this
folder is on its `pages` branch. It copies this folder into a new repository on
your GitHub account, creates the database, and asks for the ADMIN_KEY. Link:

https://deploy.workers.cloudflare.com/?url=https://github.com/mikejwelec/deep-sea-fishing-play/tree/pages/leaderboard

This route has not been tried for this project. The terminal steps above are
the tested path up to the point of the real upload.

## Set the admin password (ADMIN_KEY)

The admin password lets you remove entries. Until you set it, the remove
command is switched off completely.

Make up a long random password (30 or more characters, for example from a
password manager), then run:

```
npx wrangler secret put ADMIN_KEY
```

Paste the password when asked and press Enter. Keep it somewhere safe. Never
put it in `index.html` or anywhere in the repository.

(You can also set it in the Cloudflare dashboard: Workers & Pages, click
`fish-off-board`, Settings, Variables and Secrets, Add, type "Secret", name
`ADMIN_KEY`.)

## Remove an entry

1. Find the entry's three name numbers. Open this in a browser (use your own
   address and the day you want):

   ```
   https://fish-off-board.YOUR-NAME.workers.dev/board?day=2026-12-25
   ```

   Each entry shows `"name":[3,7,482]` next to its rank and score. Use the
   rank and score to spot the one you want. The last of the three numbers is
   the number shown in the player's name in the game.

2. Run this one command, with your address, your password, the day and the
   three numbers filled in:

   ```
   curl -X POST https://fish-off-board.YOUR-NAME.workers.dev/admin/remove -H "Authorization: Bearer YOUR-ADMIN-KEY" -H "Content-Type: application/json" -d "{\"day\":\"2026-12-25\",\"name\":[3,7,482],\"ban\":false}"
   ```

   The answer says how many rows were removed, for example
   `{"ok":true,"removed":1,"banned":0}`.

To also ban that device, change `false` to `true`. A ban deletes all of that
device's scores on every day and quietly ignores anything it sends from then
on. The cheater still sees a normal "score accepted" answer, so they do not
know they are banned.

Good to know: two different players can, rarely, end up with the same name.
The command removes every entry with that name on that day.

## Rules the service enforces

- A score is only accepted for today's date (UTC). For 15 minutes after
  midnight UTC, yesterday's date is still accepted so a game that was in
  progress can finish.
- The score must equal the sum of the fish in the casts. At most 5 casts, at
  most 8 fish per cast, each fish worth 1 to `MAX_FISH` points.
- Weight must be 0 to 200 kg. Play time must be at least `MIN_SECS` seconds.
- One row per device per day. Only the best result is kept.
- At most 60 submits per device per day.
- At most 30 submits per minute from one network address. Cloudflare keeps
  that counter itself. This service never stores the address.
- Only the game's own website (and a copy running on your own computer) may
  call the service from a browser.

`MAX_FISH`, `MIN_SECS` and `ALLOWED_ORIGINS` (the list of websites allowed to
use the board, separated by commas) are plain settings in `wrangler.jsonc`.
Change them there and run `npm run deploy` again.

## What the free plan gives you

Cloudflare's free plan allows 100,000 requests per day to the Worker, and for
the database 5 million rows read per day, 100,000 rows written per day and
5 GB of storage. Working out a player's rank reads one row for every player
that day, so the "rows read" number is the one that runs out first. As a rough
guide, the free plan is comfortable up to about 1,000 players a day. If a
daily limit is hit, the board stops answering until midnight UTC and then
recovers by itself. Nothing is lost. The paid plan (5 US dollars a month)
raises all of these limits by a very large amount.

## For developers

- `src/index.js`: the whole service.
- `migrations/0001_init.sql`: the database tables.
- `wrangler.jsonc`: Cloudflare settings (database, rate limit, nightly clean-up).
- `test/board.test.js`: automated tests. Run them with `npm test`.
- Run it on your own computer with `npm run dev`, then open http://localhost:8787

Endpoints:

- `GET /` health check.
- `POST /score` with `{day, id, name:[a,b,n], score, kg, casts, secs}` gives `{ok, rank, total, best:{score,kg}}`.
- `POST /cup` with `{week, id, name:[a,b,n], kg}` is the weekend contest. `week` is the Saturday, and it is only taken on that Saturday and Sunday (UTC). The heaviest fish counts. Its board is `GET /board?day=cYYYY-MM-DD`.
- `GET /board?day=YYYY-MM-DD&id=...&cc=..` gives `{day, total, top:[...], me}`. With `cc` it also gives `ccTotal` and `me.countryRank`.
- `POST /admin/remove` with `{day, name:[a,b,n], ban}` and the admin password.
