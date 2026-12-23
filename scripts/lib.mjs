// Shared Aobi logic: dash odds, payout math, the small neural odds model,
// Elo ratings, API normalization and bet settlement.
// Used by scripts/update-matches.mjs and scripts/test.mjs. Zero dependencies.

// ---------------------------------------------------------------- odds math
// Erdem's rule: odds are x-to-one written with a dash (52-1, 5-2, 1-3).
// At 52-1 a win pays 52x the stake in profit PLUS the stake back.

// Tidy fraction ladder, as [numerator, denominator] profit multipliers.
const LADDER = [
  [1, 20], [1, 16], [1, 12], [1, 10], [1, 9], [1, 8], [1, 7], [1, 6],
  [1, 5], [2, 9], [1, 4], [2, 7], [3, 10], [1, 3], [4, 11], [2, 5],
  [4, 9], [1, 2], [8, 15], [4, 7], [8, 13], [2, 3], [8, 11], [4, 5],
  [5, 6], [10, 11], [1, 1], [11, 10], [6, 5], [5, 4], [11, 8], [3, 2],
  [13, 8], [7, 4], [15, 8], [2, 1], [21, 10], [11, 5], [9, 4], [5, 2],
  [11, 4], [3, 1], [10, 3], [7, 2], [4, 1], [9, 2], [5, 1], [11, 2],
  [6, 1], [13, 2], [7, 1], [15, 2], [8, 1], [17, 2], [9, 1], [10, 1],
  [11, 1], [12, 1], [14, 1], [16, 1], [18, 1], [20, 1], [22, 1], [25, 1],
  [28, 1], [33, 1], [40, 1], [50, 1], [52, 1], [66, 1], [80, 1], [100, 1],
];

/** Snap a raw profit multiplier down to the tidy ladder (never more generous). */
export function snapMultiplier(m) {
  if (!Number.isFinite(m) || m <= 0) return { label: '1-20', multiplier: 1 / 20 };
  let best = LADDER[0];
  for (const frac of LADDER) {
    if (frac[0] / frac[1] <= m) best = frac;
    else break;
  }
  return { label: `${best[0]}-${best[1]}`, multiplier: best[0] / best[1] };
}

export function formatDashOdds(m) {
  return snapMultiplier(m).label;
}

/** Probability -> dash odds with a small margin baked in. */
export function oddsFromProbability(p, margin = 0.04) {
  const prob = Math.min(0.99, Math.max(0.001, p));
  const adjusted = Math.min(0.995, prob * (1 + margin));
  const rawMultiplier = (1 - adjusted) / adjusted;
  const snapped = snapMultiplier(rawMultiplier);
  return { label: snapped.label, multiplier: snapped.multiplier, probability: round(prob, 4) };
}

/** Total return (profit + stake back) for a winning bet. */
export function payout(stake, multiplier) {
  return round(stake + stake * multiplier, 2);
}

/** Effective profit multiplier of a combined bet from its legs' multipliers. */
export function combinedMultiplier(multipliers) {
  const total = multipliers.reduce((acc, m) => acc * (1 + m), 1);
  return total - 1;
}

export function round(n, places = 2) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}

// ------------------------------------------------------- neural odds model
// A tiny MLP: 3 inputs -> 6 hidden (tanh) -> 3 outputs (home/draw/away
// softmax). Weights live in data/model.json and learn online from finished
// results. Inference is a few dozen multiplications, so odds for a brand-new
// match are calculated instantly wherever this runs.

export function defaultModel() {
  // Hand-set starting weights: rating diff and home advantage push towards
  // home, draw base rate feeds the draw output. Training refines from here.
  return {
    version: 1,
    trainedOn: 0,
    processedMatchIds: [],
    hiddenBias: [0.1, -0.1, 0.2, 0, -0.2, 0.1],
    inputWeights: [
      // [ratingDiff, homeAdvantage, drawBase] per hidden unit
      // Scaled so equal football teams price near 42/27/31 (home/draw/away)
      // and a 400-point rating gap is a strong but not absurd favourite.
      [0.64, 0.2, -0.12],
      [0.48, 0.16, 0.08],
      [-0.16, 0.04, 0.72],
      [0.12, 0.08, 0.48],
      [-0.6, -0.16, -0.08],
      [-0.44, -0.12, 0.12],
    ],
    outputBias: [0, -0.8, 0],
    outputWeights: [
      // per output [home, draw, away], weights over hidden units
      [0.56, 0.36, -0.2, -0.08, -0.48, -0.32],
      [-0.12, 0.04, 0.64, 0.4, -0.12, 0.0],
      [-0.48, -0.32, -0.2, -0.08, 0.56, 0.36],
    ],
  };
}

function features({ ratingDiff = 0, homeAdvantage = 0.35, drawBase = 0.25 }) {
  return [
    Math.max(-2, Math.min(2, ratingDiff / 400)),
    homeAdvantage,
    drawBase,
  ];
}

function forward(model, x) {
  const hidden = model.inputWeights.map((w, i) =>
    Math.tanh(w[0] * x[0] + w[1] * x[1] + w[2] * x[2] + model.hiddenBias[i]));
  const logits = model.outputWeights.map((w, o) =>
    w.reduce((sum, wi, i) => sum + wi * hidden[i], model.outputBias[o]));
  return { hidden, logits };
}

function softmax(logits) {
  const max = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

/** Win/draw/loss probabilities. Draw is masked out for no-draw sports. */
export function predictProbabilities(model, input) {
  const { logits } = forward(model, features(input));
  let [home, draw, away] = softmax(logits);
  if (!input.drawAllowed) {
    const total = home + away;
    home /= total; away /= total; draw = 0;
  }
  return { home: round(home, 4), draw: round(draw, 4), away: round(away, 4) };
}

/** One online gradient step from a finished result. Mutates and returns model. */
export function trainOnResult(model, input, outcome, lr = 0.02) {
  const x = features(input);
  const { hidden, logits } = forward(model, x);
  const probs = softmax(logits);
  const target = [0, 0, 0];
  target[{ home: 0, draw: 1, away: 2 }[outcome]] = 1;
  const dLogits = probs.map((p, i) => p - target[i]);

  const dHidden = hidden.map((h, i) => {
    let grad = 0;
    for (let o = 0; o < 3; o++) grad += dLogits[o] * model.outputWeights[o][i];
    return grad * (1 - h * h);
  });

  for (let o = 0; o < 3; o++) {
    for (let i = 0; i < hidden.length; i++) {
      model.outputWeights[o][i] -= lr * dLogits[o] * hidden[i];
    }
    model.outputBias[o] -= lr * dLogits[o];
  }
  for (let i = 0; i < hidden.length; i++) {
    for (let j = 0; j < 3; j++) model.inputWeights[i][j] -= lr * dHidden[i] * x[j];
    model.hiddenBias[i] -= lr * dHidden[i];
  }
  model.trainedOn += 1;
  return model;
}

// ------------------------------------------------------------- Elo ratings
export function defaultRatings() {
  return { version: 1, teams: {}, processedMatchIds: [] };
}

const ratingKey = (sport, name) => `${sport}:${String(name).trim().toLowerCase()}`;

export function getRating(ratings, sport, name) {
  return ratings.teams[ratingKey(sport, name)]?.rating ?? 1500;
}

/**
 * Update Elo ratings (and optionally train the model) from finished matches.
 * Idempotent: each match id is processed at most once, ever.
 * Returns the number of newly processed matches.
 */
export function learnFromMatches(ratings, model, matches, sportConfig = {}) {
  const seen = new Set(ratings.processedMatchIds);
  let processed = 0;
  for (const match of matches) {
    if (match.status !== 'finished' || !match.result) continue;
    if (seen.has(match.id)) continue;
    const cfg = sportConfig[match.sport] ?? {};
    const homeKey = ratingKey(match.sport, match.home.name);
    const awayKey = ratingKey(match.sport, match.away.name);
    const homeRating = getRating(ratings, match.sport, match.home.name);
    const awayRating = getRating(ratings, match.sport, match.away.name);
    const homeAdvPoints = cfg.homeAdvantagePoints ?? 35;

    if (model) {
      trainOnResult(model, {
        ratingDiff: homeRating - awayRating,
        homeAdvantage: cfg.homeAdvantage ?? 0.35,
        drawBase: cfg.drawBase ?? 0.25,
        drawAllowed: cfg.drawAllowed ?? true,
      }, match.result);
      model.processedMatchIds.push(match.id);
    }

    const expectedHome = 1 / (1 + 10 ** (-(homeRating + homeAdvPoints - awayRating) / 400));
    const scoreHome = match.result === 'home' ? 1 : match.result === 'draw' ? 0.5 : 0;
    const k = cfg.eloK ?? 20;
    const delta = k * (scoreHome - expectedHome);
    ratings.teams[homeKey] = {
      name: match.home.name, sport: match.sport,
      rating: round(homeRating + delta, 1),
      played: (ratings.teams[homeKey]?.played ?? 0) + 1,
    };
    ratings.teams[awayKey] = {
      name: match.away.name, sport: match.sport,
      rating: round(awayRating - delta, 1),
      played: (ratings.teams[awayKey]?.played ?? 0) + 1,
    };
    seen.add(match.id);
    ratings.processedMatchIds.push(match.id);
    processed += 1;
  }
  // Cap stored ids so the files stay small; ratings themselves persist.
  if (ratings.processedMatchIds.length > 5000) {
    ratings.processedMatchIds = ratings.processedMatchIds.slice(-5000);
  }
  if (model && model.processedMatchIds.length > 5000) {
    model.processedMatchIds = model.processedMatchIds.slice(-5000);
  }
  return processed;
}

// -------------------------------------------------------- API normalization
const FINISHED = new Set(['FT', 'AET', 'PEN', 'AOT', 'AP', 'Finished', 'finished', 'Ended', 'ended', 'FT_PEN']);
const LIVE = new Set(['1H', '2H', 'HT', 'ET', 'BT', 'P', 'LIVE', 'Q1', 'Q2', 'Q3', 'Q4', 'OT', 'In Play', 'inplay']);
const POSTPONED = new Set(['PST', 'Postponed', 'postponed', 'SUSP', 'INT']);
const CANCELLED = new Set(['CANC', 'Cancelled', 'canceled', 'ABD', 'AWD', 'WO']);

export function mapStatus(raw) {
  const s = String(raw ?? '').trim();
  if (FINISHED.has(s)) return 'finished';
  if (LIVE.has(s)) return 'live';
  if (POSTPONED.has(s)) return 'postponed';
  if (CANCELLED.has(s)) return 'cancelled';
  return 'scheduled';
}

function resultFromScore(home, away) {
  if (home == null || away == null) return null;
  if (home > away) return 'home';
  if (home < away) return 'away';
  return 'draw';
}

function teamOf(t) {
  if (!t) return { name: 'Unknown', logo: null };
  return { name: t.name ?? 'Unknown', logo: t.logo ?? t.image ?? null };
}

/** API-SPORTS football fixture -> normalized match. */
export function normalizeFootball(item) {
  const status = mapStatus(item?.fixture?.status?.short);
  const homeScore = item?.goals?.home ?? null;
  const awayScore = item?.goals?.away ?? null;
  return {
    id: `football-${item?.fixture?.id}`,
    sport: 'football',
    league: item?.league?.name ?? 'Football',
    leagueLogo: item?.league?.logo ?? null,
    kickoff: item?.fixture?.date ?? null,
    status,
    home: teamOf(item?.teams?.home),
    away: teamOf(item?.teams?.away),
    score: homeScore == null && awayScore == null ? null : { home: homeScore, away: awayScore },
    result: status === 'finished' ? resultFromScore(homeScore, awayScore) : null,
  };
}

function scoreOf(scores, side) {
  if (!scores) return null;
  const s = scores[side];
  if (s == null) return null;
  if (typeof s === 'number') return s;
  // basketball: {quarter_1..4, over_time, total}; baseball/hockey similar totals
  if (typeof s.total === 'number') return s.total;
  if (typeof s.points === 'number') return s.points;
  if (typeof s.runs === 'number') return s.runs;
  if (typeof s.goals === 'number') return s.goals;
  return null;
}

/**
 * Generic API-SPORTS /games item (basketball, baseball, hockey, rugby,
 * handball, volleyball, AFL, American football, NBA). Shapes vary a little
 * per sport, so this reads defensively.
 */
export function normalizeGame(sport, item) {
  const rawStatus = item?.status?.short ?? item?.status?.long ?? item?.status;
  const status = mapStatus(rawStatus);
  const homeScore = scoreOf(item?.scores, 'home');
  const awayScore = scoreOf(item?.scores, 'away');
  return {
    id: `${sport}-${item?.id ?? item?.game?.id}`,
    sport,
    league: item?.league?.name ?? item?.country?.name ?? sport,
    leagueLogo: item?.league?.logo ?? null,
    kickoff: item?.date ?? item?.game?.date?.date ?? item?.time ?? null,
    status,
    home: teamOf(item?.teams?.home),
    away: teamOf(item?.teams?.away),
    score: homeScore == null && awayScore == null ? null : { home: homeScore, away: awayScore },
    result: status === 'finished' ? resultFromScore(homeScore, awayScore) : null,
  };
}

export function normalizeMatch(sport, item) {
  return sport === 'football' ? normalizeFootball(item) : normalizeGame(sport, item);
}

/** Attach probabilities + dash odds to a scheduled match. */
export function priceMatch(match, ratings, model, cfg = {}) {
  if (match.status !== 'scheduled') return { ...match, probabilities: null, odds: null };
  const probabilities = predictProbabilities(model, {
    ratingDiff: getRating(ratings, match.sport, match.home.name)
      - getRating(ratings, match.sport, match.away.name),
    homeAdvantage: cfg.homeAdvantage ?? 0.35,
    drawBase: cfg.drawBase ?? 0.25,
    drawAllowed: cfg.drawAllowed ?? true,
  });
  const odds = {
    home: oddsFromProbability(probabilities.home),
    away: oddsFromProbability(probabilities.away),
  };
  if (cfg.drawAllowed ?? true) odds.draw = oddsFromProbability(probabilities.draw);
  return { ...match, probabilities, odds };
}

// ------------------------------------------------------------ bet settlement
/**
 * Settle a bet against known matches.
 * bet: { stake, legs: [{ matchId, outcome: 'home'|'draw'|'away', multiplier }] }
 * Void legs (postponed/cancelled) drop out of combined bets; a bet with only
 * void legs is refunded. Returns { status, payout } where status is
 * 'pending' | 'won' | 'lost' | 'void' and payout is the total return.
 */
export function settleBet(bet, matchesById) {
  let anyPending = false;
  let anyLost = false;
  const wonMultipliers = [];
  let voidLegs = 0;
  for (const leg of bet.legs) {
    const match = matchesById[leg.matchId];
    if (!match || match.status === 'scheduled' || match.status === 'live') {
      anyPending = true;
    } else if (match.status === 'postponed' || match.status === 'cancelled') {
      voidLegs += 1;
    } else if (match.status === 'finished') {
      if (match.result === leg.outcome) wonMultipliers.push(leg.multiplier);
      else anyLost = true;
    } else {
      anyPending = true;
    }
  }
  if (anyLost) return { status: 'lost', payout: 0 };
  if (anyPending) return { status: 'pending', payout: 0 };
  if (wonMultipliers.length === 0) return { status: 'void', payout: bet.stake };
  return { status: 'won', payout: payout(bet.stake, combinedMultiplier(wonMultipliers)) };
}
