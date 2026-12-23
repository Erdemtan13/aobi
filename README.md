# Aobi — fake-money sports betting

Aobi looks like a sportsbook but is **not gambling**: you bet virtual
**Aobi coins (A$)** that cannot be bought, sold or cashed out. Nominal rate
**A$10 = $1**, display only. Odds are x-to-one written with a dash
(**52-1**, **5-2**, **1-3**): at 52-1 a win pays 52× your stake in profit
**plus your stake back**. No free refills — if you go broke, you earn coins
back by completing tasks in the Aobi Coins menu.

## How it works (no server)

```
GitHub Actions (every 2 hours)
  └─ scripts/update-matches.mjs
       ├─ fetches fixtures/results from API-SPORTS
       ├─ learns from finished matches (Elo ratings + neural odds model)
       ├─ prices every upcoming match (probabilities → dash odds)
       └─ commits data/matches.json
GitHub Pages (static site)
  └─ index.html reads data/matches.json; wallet/bets/tasks live in
     each visitor's browser (localStorage)
```

You never host or pay for a server. New matches get odds automatically on
the next scheduled run (fixtures are known days ahead, and betting locks at
kickoff, so the 2-hour gap does not matter).

## Setup (step by step)

### 1. Create the GitHub repo and upload these files
- On github.com: **New repository** → name it `aobi` → Public → Create.
- Upload **all files from this package, keeping the folder structure**
  (including the hidden `.github/workflows/update-matches.yml`).
  Easiest: unzip, then drag the whole contents into
  **Add file → Upload files**. Or with git:
  ```bash
  cd aobi
  git init && git add . && git commit -m "Aobi"
  git branch -M main
  git remote add origin https://github.com/YOUR-USERNAME/aobi.git
  git push -u origin main
  ```

### 2. Get your free API-SPORTS key
- Register at **dashboard.api-football.com** (no card needed).
- Open **My Access** and copy your API key. One key works for all
  API-SPORTS sports (football, basketball, baseball, hockey, rugby, …).

### 3. Add the key as a GitHub secret (never in code)
- In your repo: **Settings → Secrets and variables → Actions →
  New repository secret**.
- Name: `API_SPORTS_KEY` — Value: paste your key → **Add secret**.
- ⚠️ Never paste the key into any file, commit, or chat. The workflow reads
  it from secrets; the script never logs it.

### 4. Allow the workflow to commit data
- **Settings → Actions → General → Workflow permissions** →
  select **Read and write permissions** → Save.
- (The workflow also declares `permissions: contents: write` itself.)

### 5. Run it once manually
- **Actions tab → "Update Aobi matches" → Run workflow**.
- It should finish green and create a commit updating `data/matches.json`
  with real fixtures (team logos included from the API).
- If it fails, read the log: missing secret and API quota errors are the
  usual suspects. A failed run never overwrites your existing data.

### 6. Turn on GitHub Pages
- **Settings → Pages → Build and deployment → Source: Deploy from a branch**
  → Branch: `main`, folder: `/ (root)` → Save.
- Your site appears at `https://YOUR-USERNAME.github.io/aobi/`
  (give it a minute on first deploy).

Done. From then on the Action refreshes matches and odds every 2 hours and
Pages serves the new data automatically.

## Quota math (free tier)

API-SPORTS free plan: **100 requests/day per sport API**.
Default Aobi setup: 12 runs/day × 3 dates fetched (yesterday, today,
tomorrow) = **36 calls/day per enabled sport** — well under the limit.
Yesterday's results are fetched so bets settle; tomorrow's fixtures so odds
are ready early.

Want fresher data? Edit the cron in `.github/workflows/update-matches.yml`
(e.g. hourly = 72 calls/day/sport, still OK; every 30 min would exceed the
free tier). Want fewer calls? Run the script with `--days 2`.

## Adding more sports

Edit `config/sports.json` and flip `"enabled": true` for a sport.
Already configured: football ✅, basketball ✅, NBA, baseball, hockey,
rugby, handball, volleyball, AFL, American football.
Each sport's config sets whether draws are possible, home advantage and
draw rate for the odds model — you do not need to know each sport's rules;
settlement is generic (final score from the API decides, postponed/cancelled
voids the leg and refunds if the whole bet voids).

Formula 1 and MMA are present but disabled with notes: a race winner /
fight card is not home-vs-away, so they need their own market type first.
Tennis/golf/cricket are not in API-SPORTS and would need a second provider.

## Test without a key (mock mode)

```bash
npm test        # odds math, model, normalization, settlement tests
npm run mock    # writes fictional sample matches to data/matches.json
```
Then open `index.html` — via a local server (`npx serve .`) or just
double-click it; opened as a file it falls back to a small embedded sample
because browsers block reading local JSON files. The shipped
`data/matches.json` is mock sample data, clearly marked; the first real
Action run replaces it.

## How the odds model learns

- `data/ratings.json` — Elo-style rating per team, updated from every
  finished match (each match processed once only, so reruns are safe).
- `data/model.json` — a small neural network (rating difference + home
  advantage + draw base rate → home/draw/away probabilities). It takes one
  gradient step from each finished result, so it slowly learns your leagues.
- Probabilities become dash odds with a small margin, snapped to a tidy
  fraction ladder (…5-2, 11-4, 3-1…).

Both files are committed by the Action, so the model keeps its memory
between runs with no database.

## Notes & cautions

- **Fake money only.** Keep it that way: adding real-money purchases or
  cash-out would turn Aobi into actual gambling with licensing requirements.
- **Team logos** come from API-SPORTS image URLs. Crests are trademarks —
  check the API's terms before using them on a public/commercial site.
- Balances are per-browser (localStorage). Accounts and a shared leaderboard
  would need a free-tier database (e.g. Supabase) later — still no server
  of your own.
- The updater was built against the documented API-SPORTS response shapes
  and tested with mock data and unit tests; per-sport response shapes vary
  slightly, so check the first Action run's log after enabling a new sport.
