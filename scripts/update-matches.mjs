#!/usr/bin/env node
// Aobi data updater — runs in GitHub Actions (or locally), no server needed.
//
// What it does:
//   1. Fetches fixtures/results from API-SPORTS for enabled sports
//      (config/sports.json), yesterday + today + tomorrow by default.
//   2. Learns from finished matches: Elo ratings (data/ratings.json) and
//      the small neural odds model (data/model.json), each match once only.
//   3. Prices every upcoming match (probabilities -> dash odds like 5-2).
//   4. Writes data/matches.json, which the static site reads.
//
// Quota math (free tier = 100 requests/day per sport API):
//   default schedule every 2 hours = 12 runs/day x 3 dates = 36 calls/day
//   per enabled sport. Comfortably under the limit.
//   One-time bootstrap: the first run for a sport also fetches the past
//   45 days of results (44 extra calls that day, still under 100) so team
//   ratings start from real form instead of every team at 1500 — without
//   it, every match would price identically until results trickled in.
//
// Usage:
//   API_SPORTS_KEY=xxxx node scripts/update-matches.mjs
//   node scripts/update-matches.mjs --mock      # fictional sample, no key
//   node scripts/update-matches.mjs --days 5    # fetch 5 dates instead of 3
// Env overrides: AOBI_DAYS, AOBI_SPORTS=football,basketball
//
// Safety: if the key is missing, or every fetch fails, it exits non-zero
// WITHOUT overwriting the existing data files. The key is never logged.

import { readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultModel, defaultRatings, learnFromMatches,
  normalizeMatch, priceMatch,
} from './lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data');

const args = process.argv.slice(2);
const mock = args.includes('--mock');
const daysArg = args.indexOf('--days');
const DAYS = Math.max(1, Math.min(14,
  Number(daysArg >= 0 ? args[daysArg + 1] : process.env.AOBI_DAYS ?? 3) || 3));
const BOOTSTRAP_DAYS = Math.max(0, Math.min(60,
  Number(process.env.AOBI_BOOTSTRAP_DAYS ?? 45) || 0));

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, path);
}

function pastDateStrings(daysBack) {
  // Dates from daysBack ago up to 2 days ago (yesterday is in the normal fetch).
  const out = [];
  for (let i = daysBack; i >= 2; i--) {
    out.push(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
  }
  return out;
}

function dateStrings(count) {
  // Centered on today (UTC): yesterday, today, tomorrow for count=3.
  const start = -Math.floor((count - 1) / 2);
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.now() + (start + i) * 86400000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

async function fetchSportDay(sport, cfg, date, key) {
  const path = cfg.path
    .replace('{date}', date)
    .replace('{season}', date.slice(0, 4));
  const url = `https://${cfg.host}${path}`;
  const res = await fetch(url, {
    headers: { 'x-apisports-key': key },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  // API-SPORTS reports errors in the envelope, sometimes with HTTP 200.
  const errors = body?.errors;
  const hasErrors = Array.isArray(errors)
    ? errors.length > 0
    : errors && Object.keys(errors).length > 0;
  if (hasErrors) throw new Error(`API error: ${JSON.stringify(errors).slice(0, 200)}`);
  if (!Array.isArray(body?.response)) throw new Error('Unexpected response shape');
  return body.response.map((item) => normalizeMatch(sport, item));
}

// ------------------------------------------------------------ mock sample
function mockMatches(ratings, model, sports) {
  const now = Date.now();
  const at = (hours) => new Date(now + hours * 3600000).toISOString();
  const raw = [
    { id: 'mock-football-1', sport: 'football', league: 'Sample League', kickoff: at(5), status: 'scheduled', home: { name: 'Harbor City', logo: null }, away: { name: 'Real Example', logo: null }, score: null, result: null },
    { id: 'mock-football-2', sport: 'football', league: 'Sample League', kickoff: at(9), status: 'scheduled', home: { name: 'Northgate United', logo: null }, away: { name: 'Athletic Demo', logo: null }, score: null, result: null },
    { id: 'mock-football-3', sport: 'football', league: 'Sample Cup', kickoff: at(29), status: 'scheduled', home: { name: 'FC Placeholder', logo: null }, away: { name: 'Harbor City', logo: null }, score: null, result: null },
    { id: 'mock-basketball-1', sport: 'basketball', league: 'Sample Hoops', kickoff: at(7), status: 'scheduled', home: { name: 'Metro Giants', logo: null }, away: { name: 'Bay City Waves', logo: null }, score: null, result: null },
    { id: 'mock-basketball-2', sport: 'basketball', league: 'Sample Hoops', kickoff: at(26), status: 'scheduled', home: { name: 'Capital Kings', logo: null }, away: { name: 'Metro Giants', logo: null }, score: null, result: null },
    { id: 'mock-football-0', sport: 'football', league: 'Sample League', kickoff: at(-20), status: 'finished', home: { name: 'Athletic Demo', logo: null }, away: { name: 'Northgate United', logo: null }, score: { home: 2, away: 1 }, result: 'home' },
  ];
  // Give sample teams varied ratings so the sample odds look alive,
  // without writing fictional teams into the real ratings file.
  const sampleRatings = structuredClone(ratings);
  const seed = { 'Harbor City': 1620, 'Real Example': 1490, 'Northgate United': 1555, 'Athletic Demo': 1470, 'FC Placeholder': 1410, 'Metro Giants': 1580, 'Bay City Waves': 1505, 'Capital Kings': 1445 };
  for (const [name, rating] of Object.entries(seed)) {
    for (const sport of ['football', 'basketball']) {
      sampleRatings.teams[`${sport}:${name.toLowerCase()}`] = { name, sport, rating, played: 10 };
    }
  }
  return raw.map((m) => priceMatch(m, sampleRatings, model, sports[m.sport] ?? {}));
}

// ------------------------------------------------------------------- main
async function main() {
  const config = await readJson(join(ROOT, 'config', 'sports.json'), { sports: {} });
  const sports = config.sports ?? {};
  let enabled = Object.entries(sports).filter(([, cfg]) => cfg.enabled);
  if (process.env.AOBI_SPORTS) {
    const wanted = new Set(process.env.AOBI_SPORTS.split(',').map((s) => s.trim()));
    enabled = enabled.filter(([name]) => wanted.has(name));
  }
  if (enabled.length === 0) {
    console.error('No sports enabled in config/sports.json — nothing to do.');
    process.exit(1);
  }

  const ratings = await readJson(join(DATA, 'ratings.json'), defaultRatings());
  const model = await readJson(join(DATA, 'model.json'), defaultModel());
  const previous = await readJson(join(DATA, 'matches.json'), { matches: [] });

  let matches;
  let source;
  let callsUsed = 0;

  if (mock) {
    matches = mockMatches(ratings, model, sports);
    source = 'mock-sample';
    console.log(`Mock mode: generated ${matches.length} fictional sample matches.`);
  } else {
    const key = process.env.API_SPORTS_KEY;
    if (!key) {
      console.error('API_SPORTS_KEY is not set. Refusing to overwrite data. '
        + 'Add it as a GitHub Actions secret (see README) or run with --mock.');
      process.exit(2);
    }
    const dates = dateStrings(DAYS);

    // One-time ratings bootstrap per sport: learn Elo + model from the
    // past BOOTSTRAP_DAYS of finished results before pricing anything,
    // so odds differ per match from the very first real run.
    ratings.bootstrap = ratings.bootstrap ?? {};
    for (const [sport, cfg] of enabled) {
      const knownTeams = Object.values(ratings.teams)
        .filter((t) => t.sport === sport).length;
      const lastBootstrap = Date.parse(ratings.bootstrap[sport] ?? '');
      const bootstrapDue = BOOTSTRAP_DAYS > 0 && knownTeams < 60
        && (Number.isNaN(lastBootstrap)
          || Date.now() - lastBootstrap > 30 * 86400000);
      if (!bootstrapDue) continue;
      const history = [];
      let bootstrapFailures = 0;
      for (const date of pastDateStrings(BOOTSTRAP_DAYS)) {
        callsUsed += 1;
        try {
          history.push(...await fetchSportDay(sport, cfg, date, key));
        } catch (err) {
          bootstrapFailures += 1;
          console.error(`${sport} bootstrap ${date}: FAILED (${err.message})`);
        }
      }
      history.sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
      const learned = learnFromMatches(ratings, model, history, sports);
      ratings.bootstrap[sport] = new Date().toISOString();
      console.log(`${sport} bootstrap: learned from ${learned} past matches `
        + `(${history.length} fetched, ${bootstrapFailures} failed days).`);
    }

    const fresh = [];
    const failedSports = new Set();
    let successes = 0;

    for (const [sport, cfg] of enabled) {
      for (const date of dates) {
        callsUsed += 1;
        try {
          const dayMatches = await fetchSportDay(sport, cfg, date, key);
          fresh.push(...dayMatches);
          successes += 1;
          console.log(`${sport} ${date}: ${dayMatches.length} matches`);
        } catch (err) {
          failedSports.add(sport);
          console.error(`${sport} ${date}: FAILED (${err.message})`);
        }
      }
    }

    if (successes === 0) {
      console.error('Every API fetch failed. Keeping existing data untouched.');
      process.exit(1);
    }

    // Keep previous matches for sports that failed entirely this run,
    // so one flaky API does not blank that sport on the site.
    const freshSports = new Set(fresh.map((m) => m.sport));
    const retained = (previous.matches ?? []).filter(
      (m) => failedSports.has(m.sport) && !freshSports.has(m.sport));
    if (retained.length) console.log(`Retained ${retained.length} previous matches for failed sports.`);

    // Dedupe by id (same match can appear on two fetched dates).
    const byId = new Map();
    for (const m of [...retained, ...fresh]) byId.set(m.id, m);
    matches = [...byId.values()];
    source = 'api-sports';

    // Learn from newly finished real matches (idempotent).
    const learned = learnFromMatches(ratings, model, matches, sports);
    if (learned) console.log(`Learned from ${learned} newly finished matches.`);
  }

  // Prune: keep recent finished (for bet settlement) + upcoming two weeks.
  const now = Date.now();
  matches = matches
    .filter((m) => {
      const t = Date.parse(m.kickoff ?? '');
      return Number.isNaN(t) || (t >= now - 3 * 86400000 && t <= now + 14 * 86400000);
    })
    .sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));

  // Price everything still to play. (Mock matches are already priced with
  // sample ratings; repricing them with the real ratings file would flatten
  // the sample odds, so leave those as generated.)
  if (!mock) {
    matches = matches.map((m) => priceMatch(m, ratings, model, sports[m.sport] ?? {}));
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    source,
    note: source === 'mock-sample'
      ? 'FICTIONAL SAMPLE DATA from --mock mode. Run the GitHub Action with a real API_SPORTS_KEY to replace it.'
      : 'Real fixtures from API-SPORTS. Odds calculated by the Aobi model. Fake money only.',
    callsUsed,
    matches,
  };

  await writeJsonAtomic(join(DATA, 'matches.json'), payload);
  if (!mock) {
    await writeJsonAtomic(join(DATA, 'ratings.json'), ratings);
    await writeJsonAtomic(join(DATA, 'model.json'), model);
  }
  console.log(`Wrote data/matches.json: ${matches.length} matches, source=${source}, apiCalls=${callsUsed}.`);
}

main().catch((err) => {
  console.error(`Update failed: ${err.message}`);
  process.exit(1);
});
