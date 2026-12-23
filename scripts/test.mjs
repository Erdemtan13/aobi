#!/usr/bin/env node
// Aobi tests — run with: npm test   (zero dependencies, Node 20+)
import assert from 'node:assert/strict';
import {
  formatDashOdds, oddsFromProbability, payout, combinedMultiplier,
  defaultModel, defaultRatings, predictProbabilities, learnFromMatches,
  normalizeFootball, normalizeGame, settleBet,
} from './lib.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// ------------------------------------------------------------ dash odds
check('dash odds formatting (x-to-one with a dash, never a slash)', () => {
  assert.equal(formatDashOdds(52), '52-1');
  assert.equal(formatDashOdds(2.5), '5-2');
  assert.equal(formatDashOdds(1 / 3), '1-3');
  assert.equal(formatDashOdds(2), '2-1');
  assert.equal(formatDashOdds(1), '1-1');
  assert.equal(formatDashOdds(0.5), '1-2');
  assert.ok(!formatDashOdds(3.7).includes('/'));
});

check('payout = profit multiplier x stake + stake back (Erdem math)', () => {
  assert.equal(payout(10, 52), 530);   // A$10 at 52-1 -> A$520 profit + A$10 back
  assert.equal(payout(100, 2.5), 350); // A$100 at 5-2
  assert.equal(payout(50, 1 / 3), 66.67);
});

check('combined multiplier multiplies (1+m) across legs', () => {
  // 2-1 and 5-2 combined: (3 x 3.5) - 1 = 9.5 -> A$10 returns A$105
  assert.equal(combinedMultiplier([2, 2.5]), 9.5);
  assert.equal(payout(10, combinedMultiplier([2, 2.5])), 105);
});

check('probability -> odds: longshots pay more, favourites pay less', () => {
  const longshot = oddsFromProbability(0.02);
  const favourite = oddsFromProbability(0.8);
  assert.ok(longshot.multiplier > 20, `longshot ${longshot.label}`);
  assert.ok(favourite.multiplier < 0.5, `favourite ${favourite.label}`);
  assert.equal(oddsFromProbability(0.5).probability, 0.5);
});

// ------------------------------------------------------------------ model
check('model probabilities sum to 1 and respect drawAllowed', () => {
  const model = defaultModel();
  const withDraw = predictProbabilities(model, { ratingDiff: 0, homeAdvantage: 0.35, drawBase: 0.26, drawAllowed: true });
  assert.ok(Math.abs(withDraw.home + withDraw.draw + withDraw.away - 1) < 0.01);
  assert.ok(withDraw.draw > 0.1, 'football should have a real draw chance');
  assert.ok(withDraw.home > withDraw.away, 'home advantage should favour home');

  const noDraw = predictProbabilities(model, { ratingDiff: 0, homeAdvantage: 0.3, drawBase: 0, drawAllowed: false });
  assert.equal(noDraw.draw, 0);
  assert.ok(Math.abs(noDraw.home + noDraw.away - 1) < 0.01);

  const mismatch = predictProbabilities(model, { ratingDiff: 400, homeAdvantage: 0.35, drawBase: 0.26, drawAllowed: true });
  assert.ok(mismatch.home > 0.6, `strong favourite home=${mismatch.home}`);
});

// ------------------------------------------------------------ normalization
check('normalize a football fixture (API-SPORTS shape)', () => {
  const m = normalizeFootball({
    fixture: { id: 12345, date: '2026-12-26T15:00:00+00:00', status: { short: 'FT', long: 'Match Finished' } },
    league: { name: 'Premier League', logo: 'https://media.api-sports.io/football/leagues/39.png' },
    teams: {
      home: { id: 33, name: 'Manchester United', logo: 'https://media.api-sports.io/football/teams/33.png' },
      away: { id: 40, name: 'Liverpool', logo: 'https://media.api-sports.io/football/teams/40.png' },
    },
    goals: { home: 2, away: 1 },
  });
  assert.equal(m.id, 'football-12345');
  assert.equal(m.status, 'finished');
  assert.equal(m.result, 'home');
  assert.equal(m.home.name, 'Manchester United');
  assert.ok(m.home.logo.endsWith('/33.png'));
  assert.deepEqual(m.score, { home: 2, away: 1 });
});

check('normalize a basketball game (API-SPORTS shape)', () => {
  const m = normalizeGame('basketball', {
    id: 987,
    date: '2026-12-26T00:30:00+00:00',
    status: { short: 'FT', long: 'Finished' },
    league: { name: 'NBA', logo: null },
    teams: {
      home: { id: 1, name: 'Metro Giants', logo: 'https://example.invalid/giants.png' },
      away: { id: 2, name: 'Bay City Waves', logo: null },
    },
    scores: {
      home: { quarter_1: 30, quarter_2: 28, quarter_3: 25, quarter_4: 27, total: 110 },
      away: { quarter_1: 25, quarter_2: 30, quarter_3: 24, quarter_4: 26, total: 105 },
    },
  });
  assert.equal(m.id, 'basketball-987');
  assert.equal(m.status, 'finished');
  assert.equal(m.result, 'home');
  assert.deepEqual(m.score, { home: 110, away: 105 });
  assert.equal(m.away.logo, null);
});

check('status mapping: postponed/cancelled/scheduled', () => {
  const base = { fixture: { id: 1, date: '2026-12-26T15:00:00+00:00', status: { short: 'PST' } }, league: {}, teams: { home: { name: 'A' }, away: { name: 'B' } }, goals: { home: null, away: null } };
  assert.equal(normalizeFootball(base).status, 'postponed');
  base.fixture.status.short = 'CANC';
  assert.equal(normalizeFootball(base).status, 'cancelled');
  base.fixture.status.short = 'NS';
  const scheduled = normalizeFootball(base);
  assert.equal(scheduled.status, 'scheduled');
  assert.equal(scheduled.result, null);
});

// ------------------------------------------------------- learning / Elo
check('Elo + model learning is idempotent per match', () => {
  const ratings = defaultRatings();
  const model = defaultModel();
  const matches = [{
    id: 'football-1', sport: 'football', status: 'finished', result: 'home',
    home: { name: 'Alpha' }, away: { name: 'Beta' },
  }];
  const cfg = { football: { drawAllowed: true, homeAdvantage: 0.35, homeAdvantagePoints: 35, drawBase: 0.26, eloK: 20 } };
  assert.equal(learnFromMatches(ratings, model, matches, cfg), 1);
  const alphaAfterFirst = ratings.teams['football:alpha'].rating;
  assert.ok(alphaAfterFirst > 1500, 'winner rating rises');
  assert.ok(ratings.teams['football:beta'].rating < 1500, 'loser rating falls');
  assert.equal(model.trainedOn, 1);

  // Same match again: no double-counting.
  assert.equal(learnFromMatches(ratings, model, matches, cfg), 0);
  assert.equal(ratings.teams['football:alpha'].rating, alphaAfterFirst);
  assert.equal(model.trainedOn, 1);
});

// -------------------------------------------------------------- settlement
check('settlement: single win/loss/pending', () => {
  const matches = {
    m1: { status: 'finished', result: 'home' },
    m2: { status: 'scheduled', result: null },
  };
  assert.deepEqual(
    settleBet({ stake: 10, legs: [{ matchId: 'm1', outcome: 'home', multiplier: 52 }] }, matches),
    { status: 'won', payout: 530 });
  assert.deepEqual(
    settleBet({ stake: 10, legs: [{ matchId: 'm1', outcome: 'away', multiplier: 2 }] }, matches),
    { status: 'lost', payout: 0 });
  assert.deepEqual(
    settleBet({ stake: 10, legs: [{ matchId: 'm2', outcome: 'home', multiplier: 2 }] }, matches),
    { status: 'pending', payout: 0 });
});

check('settlement: combined with a void leg drops that leg', () => {
  const matches = {
    m1: { status: 'finished', result: 'home' },
    m2: { status: 'postponed', result: null },
  };
  const bet = { stake: 20, legs: [
    { matchId: 'm1', outcome: 'home', multiplier: 2 },
    { matchId: 'm2', outcome: 'away', multiplier: 5 },
  ] };
  // Only the 2-1 leg counts: A$20 -> A$40 profit + A$20 back = A$60
  assert.deepEqual(settleBet(bet, matches), { status: 'won', payout: 60 });
});

check('settlement: all-void bet is refunded', () => {
  const matches = { m1: { status: 'cancelled', result: null } };
  assert.deepEqual(
    settleBet({ stake: 75, legs: [{ matchId: 'm1', outcome: 'home', multiplier: 3 }] }, matches),
    { status: 'void', payout: 75 });
});

console.log(`\nAll ${passed} tests passed.`);
