'use strict';
/* Aobi static site. Reads data/matches.json (written by the GitHub Action),
 * keeps wallet/bets/tasks in localStorage. Fake money only: A$ coins cannot
 * be bought, sold or cashed out. Odds are x-to-one with a dash (52-1, 5-2);
 * a win pays multiplier x stake in profit PLUS the stake back. */

const STORE_KEY = 'aobi-state-v1';
const START_BALANCE = 1000;

const $ = (sel) => document.querySelector(sel);
const fmtA = (n) => `A$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const round2 = (n) => Math.round(n * 100) / 100;
const payout = (stake, multiplier) => round2(stake + stake * multiplier);
const combinedMultiplier = (ms) => ms.reduce((acc, m) => acc * (1 + m), 1) - 1;
const todayKey = () => new Date().toISOString().slice(0, 10);

// ------------------------------------------------------------- state
function defaultState() {
  return {
    balance: START_BALANCE,
    bets: [],               // {id, placedAt, stake, legs:[{matchId,sport,label,outcome,oddsLabel,multiplier}], status, payout}
    claimed: {},            // taskId -> date claimed (daily/comeback) or true
    counters: { betsPlaced: 0, betsWon: 0, combinedPlaced: 0, sportsBet: [], longshotWon: 0 },
    stats: { wagered: 0, returned: 0, biggestWin: 0 },
  };
}
let state = loadState();
function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return { ...defaultState(), ...JSON.parse(raw) };
  } catch { /* corrupted storage -> start fresh */ }
  return defaultState();
}
function saveState() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch { /* private mode */ }
}

// ------------------------------------------------------------- data
let data = { matches: [], source: 'loading', generatedAt: null };
let sportFilter = 'all';
const selections = new Map(); // matchId -> outcome

// Embedded fallback so the page still demos when opened via file://
// (fetch of a local JSON file is blocked there). Clearly labelled sample.
function sampleData() {
  const at = (h) => new Date(Date.now() + h * 3600000).toISOString();
  const odd = (label, multiplier, probability) => ({ label, multiplier, probability });
  return {
    source: 'embedded-sample',
    generatedAt: new Date().toISOString(),
    matches: [
      { id: 'sample-1', sport: 'football', league: 'Sample League', kickoff: at(6), status: 'scheduled',
        home: { name: 'Harbor City', logo: null }, away: { name: 'Real Example', logo: null }, score: null, result: null,
        probabilities: { home: 0.52, draw: 0.27, away: 0.21 },
        odds: { home: odd('10-11', 10 / 11, 0.52), draw: odd('5-2', 2.5, 0.27), away: odd('7-2', 3.5, 0.21) } },
      { id: 'sample-2', sport: 'basketball', league: 'Sample Hoops', kickoff: at(9), status: 'scheduled',
        home: { name: 'Metro Giants', logo: null }, away: { name: 'Bay City Waves', logo: null }, score: null, result: null,
        probabilities: { home: 0.64, draw: 0, away: 0.36 },
        odds: { home: odd('1-2', 0.5, 0.64), away: odd('13-8', 13 / 8, 0.36) } },
    ],
  };
}

async function loadData() {
  try {
    const res = await fetch('data/matches.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch {
    data = sampleData();
  }
  settleBets();
  renderAll();
}

// ------------------------------------------------------------- settlement
// Mirrors settleBet in scripts/lib.mjs.
function settleBet(bet, byId) {
  let pending = false; let lost = false; const wonMs = []; let voids = 0;
  for (const leg of bet.legs) {
    const m = byId[leg.matchId];
    if (!m || m.status === 'scheduled' || m.status === 'live') pending = true;
    else if (m.status === 'postponed' || m.status === 'cancelled') voids += 1;
    else if (m.status === 'finished') {
      if (m.result === leg.outcome) wonMs.push(leg.multiplier); else lost = true;
    } else pending = true;
  }
  if (lost) return { status: 'lost', payout: 0 };
  if (pending) return { status: 'pending', payout: 0 };
  if (wonMs.length === 0 && voids > 0) return { status: 'void', payout: bet.stake };
  return { status: 'won', payout: payout(bet.stake, combinedMultiplier(wonMs)) };
}

function settleBets() {
  const byId = Object.fromEntries(data.matches.map((m) => [m.id, m]));
  let changed = false;
  for (const bet of state.bets) {
    if (bet.status !== 'pending') continue;
    const result = settleBet(bet, byId);
    if (result.status === 'pending') continue;
    bet.status = result.status;
    bet.payout = result.payout;
    state.balance = round2(state.balance + result.payout);
    state.stats.returned = round2(state.stats.returned + result.payout);
    if (result.status === 'won') {
      state.counters.betsWon += 1;
      state.stats.biggestWin = Math.max(state.stats.biggestWin, result.payout - bet.stake);
      if (bet.legs.some((l) => l.multiplier >= 3)) state.counters.longshotWon += 1;
    }
    changed = true;
  }
  if (changed) saveState();
}

// ------------------------------------------------------------- tasks
const TASKS = [
  { id: 'daily-checkin', name: 'Daily check-in', reward: 50, repeat: 'daily',
    desc: 'Open Aobi today.', progress: () => [1, 1] },
  { id: 'first-bet', name: 'First bet', reward: 100,
    desc: 'Place your first bet.', progress: () => [Math.min(1, state.counters.betsPlaced), 1] },
  { id: 'first-win', name: 'First win', reward: 150,
    desc: 'Win a bet.', progress: () => [Math.min(1, state.counters.betsWon), 1] },
  { id: 'combined-bet', name: 'Combo builder', reward: 150,
    desc: 'Place a combined bet (2+ selections).', progress: () => [Math.min(1, state.counters.combinedPlaced), 1] },
  { id: 'three-sports', name: 'All-rounder', reward: 200,
    desc: 'Bet on 3 different sports.', progress: () => [Math.min(3, state.counters.sportsBet.length), 3] },
  { id: 'longshot-win', name: 'Long-shot hero', reward: 300,
    desc: 'Win a bet containing a 3-1 or bigger selection.', progress: () => [Math.min(1, state.counters.longshotWon), 1] },
  { id: 'comeback', name: 'Comeback', reward: 250, repeat: 'weekly-when-broke',
    desc: 'Balance under A$50? Complete this task to get back in the game. No free refills — this is the way.',
    progress: () => [state.balance < 50 ? 1 : 0, 1] },
  { id: 'milestone-1500', name: 'Balance A$1,500', reward: 100,
    desc: 'Reach a balance of A$1,500.', progress: () => [Math.min(1500, Math.floor(state.balance)), 1500] },
  { id: 'milestone-2500', name: 'Balance A$2,500', reward: 250,
    desc: 'Reach a balance of A$2,500.', progress: () => [Math.min(2500, Math.floor(state.balance)), 2500] },
  { id: 'milestone-5000', name: 'Balance A$5,000', reward: 500,
    desc: 'Reach a balance of A$5,000.', progress: () => [Math.min(5000, Math.floor(state.balance)), 5000] },
];

function taskClaimable(task) {
  const [done, goal] = task.progress();
  if (done < goal) return false;
  const claimed = state.claimed[task.id];
  if (task.repeat === 'daily') return claimed !== todayKey();
  if (task.repeat === 'weekly-when-broke') {
    if (!claimed) return true;
    return Date.now() - Date.parse(claimed) > 7 * 86400000;
  }
  return !claimed;
}

// ------------------------------------------------------------- rendering
function crest(team) {
  const initials = team.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  if (team.logo) {
    return `<img class="crest" src="${escapeHtml(team.logo)}" alt="" loading="lazy"
      onerror="this.outerHTML='<span class=crest>${initials}</span>'">`;
  }
  return `<span class="crest">${initials}</span>`;
}
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function kickoffLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function renderWallet() {
  $('#wallet').innerHTML = `${fmtA(state.balance)}<small>≈ $${(state.balance / 10).toFixed(2)} nominal</small>`;
  const pending = state.bets.filter((b) => b.status === 'pending').length;
  const badge = $('#bets-badge');
  badge.hidden = pending === 0;
  badge.textContent = pending;
}

function renderFilters() {
  const sports = ['all', ...new Set(data.matches.map((m) => m.sport))];
  $('#sport-filters').innerHTML = sports.map((s) =>
    `<button class="filter ${s === sportFilter ? 'active' : ''}" data-sport="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('');
  document.querySelectorAll('.filter').forEach((btn) => {
    btn.addEventListener('click', () => { sportFilter = btn.dataset.sport; renderMatches(); renderFilters(); });
  });
}

function outcomeButtons(match) {
  if (!match.odds) return '';
  const locked = match.status !== 'scheduled' || Date.parse(match.kickoff) <= Date.now();
  const outcomes = match.odds.draw ? ['home', 'draw', 'away'] : ['home', 'away'];
  const names = { home: match.home.name, draw: 'Draw', away: match.away.name };
  return `<div class="odds ${outcomes.length === 2 ? 'two' : ''}">` + outcomes.map((o) => {
    const odd = match.odds[o];
    const pct = Math.round((odd.probability ?? match.probabilities?.[o] ?? 0) * 100);
    const selected = selections.get(match.id) === o ? 'selected' : '';
    return `<button class="odd ${selected}" data-match="${escapeHtml(match.id)}" data-outcome="${o}" ${locked ? 'disabled' : ''}>
      <small>${escapeHtml(names[o])} · ${pct}%</small><strong>${escapeHtml(odd.label)}</strong></button>`;
  }).join('') + '</div>';
}

function renderMatches() {
  const list = data.matches
    .filter((m) => sportFilter === 'all' || m.sport === sportFilter)
    .filter((m) => m.status === 'scheduled' || m.status === 'live' || m.status === 'finished');
  $('#matches-empty').hidden = list.length > 0;
  $('#matches').innerHTML = list.map((m) => `
    <article class="match">
      <div class="match-meta">
        <span>${escapeHtml(m.sport)} · ${escapeHtml(m.league)}</span>
        <span class="status ${escapeHtml(m.status)}">${m.status === 'finished' ? 'Full time' : kickoffLabel(m.kickoff)}</span>
      </div>
      <div class="teams">
        <div class="team">${crest(m.home)}<span class="team-name">${escapeHtml(m.home.name)}</span></div>
        <div class="vs">${m.score ? `<span class="score">${m.score.home}–${m.score.away}</span>` : 'vs'}</div>
        <div class="team away">${crest(m.away)}<span class="team-name">${escapeHtml(m.away.name)}</span></div>
      </div>
      ${outcomeButtons(m)}
    </article>`).join('');
  document.querySelectorAll('.odd').forEach((btn) => {
    btn.addEventListener('click', () => {
      const { match, outcome } = btn.dataset;
      if (selections.get(match) === outcome) selections.delete(match);
      else selections.set(match, outcome);
      renderMatches(); renderSlip();
    });
  });
  const note = $('#data-note');
  if (data.source === 'mock-sample' || data.source === 'embedded-sample') {
    note.textContent = ' Showing fictional sample matches — connect the API to get real fixtures.';
  } else if (data.generatedAt) {
    note.textContent = ` Data updated ${new Date(data.generatedAt).toLocaleString()}.`;
  }
}

function selectedLegs() {
  const byId = Object.fromEntries(data.matches.map((m) => [m.id, m]));
  return [...selections.entries()].map(([matchId, outcome]) => {
    const m = byId[matchId];
    const odd = m.odds[outcome];
    const pickName = outcome === 'draw' ? 'Draw' : m[outcome].name;
    return {
      matchId, sport: m.sport, outcome,
      label: `${m.home.name} vs ${m.away.name} — ${pickName}`,
      oddsLabel: odd.label, multiplier: odd.multiplier,
    };
  });
}

function slipMode() {
  return document.querySelector('input[name="mode"]:checked')?.value ?? 'combined';
}

function renderSlip() {
  const legs = selectedLegs();
  const slip = $('#slip');
  slip.hidden = legs.length === 0;
  if (!legs.length) return;
  $('#slip-legs').innerHTML = legs.map((leg) => `
    <div class="slip-leg"><span>${escapeHtml(leg.label)}</span>
      <span><strong>${escapeHtml(leg.oddsLabel)}</strong>
      <button data-remove="${escapeHtml(leg.matchId)}" aria-label="Remove">✕</button></span></div>`).join('');
  document.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => { selections.delete(btn.dataset.remove); renderMatches(); renderSlip(); });
  });
  $('#slip-mode').hidden = legs.length < 2;
  const stake = Number($('#stake').value) || 0;
  const mode = legs.length > 1 ? slipMode() : 'combined';
  let summary;
  if (mode === 'combined') {
    const mult = combinedMultiplier(legs.map((l) => l.multiplier));
    summary = `Combined odds <strong>${dashLabel(mult)}</strong> · potential return <strong>${fmtA(payout(stake, mult))}</strong> (profit ${fmtA(payout(stake, mult) - stake)} + stake back)`;
  } else {
    const totalStake = stake * legs.length;
    const totalReturn = legs.reduce((sum, l) => sum + payout(stake, l.multiplier), 0);
    summary = `${legs.length} singles · total stake <strong>${fmtA(totalStake)}</strong> · max return <strong>${fmtA(totalReturn)}</strong>`;
  }
  $('#slip-summary').innerHTML = summary;
}

// Display-only dash label for combined odds (payout uses exact multiplier).
function dashLabel(m) {
  const ladder = [[1,2],[2,3],[4,5],[1,1],[6,5],[5,4],[3,2],[7,4],[2,1],[5,2],[3,1],[7,2],[4,1],[5,1],[6,1],[7,1],[8,1],[10,1],[12,1],[14,1],[16,1],[20,1],[25,1],[33,1],[50,1],[100,1]];
  let best = ladder[0];
  for (const f of ladder) { if (f[0] / f[1] <= m) best = f; }
  if (m > 100) return `${Math.floor(m)}-1`;
  return `${best[0]}-${best[1]}`;
}

function placeBet() {
  const legs = selectedLegs();
  const stake = Math.floor(Number($('#stake').value) || 0);
  const error = $('#slip-error');
  error.textContent = '';
  if (!legs.length) return;
  if (stake < 1) { error.textContent = 'Enter a stake of at least A$1.'; return; }
  const mode = legs.length > 1 ? slipMode() : 'combined';
  const totalStake = mode === 'singles' ? stake * legs.length : stake;
  if (totalStake > state.balance) {
    error.textContent = `Not enough coins — balance is ${fmtA(state.balance)}. Earn more in the Aobi Coins menu.`;
    return;
  }
  // Betting locks at kickoff, even if the page was left open.
  const byId = Object.fromEntries(data.matches.map((m) => [m.id, m]));
  for (const leg of legs) {
    const m = byId[leg.matchId];
    if (!m || m.status !== 'scheduled' || Date.parse(m.kickoff) <= Date.now()) {
      error.textContent = 'One of those matches has already kicked off. Remove it and try again.';
      return;
    }
  }
  const newBets = mode === 'singles'
    ? legs.map((leg) => ({ stake, legs: [leg] }))
    : [{ stake, legs }];
  for (const bet of newBets) {
    state.bets.unshift({
      id: `bet-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      placedAt: new Date().toISOString(), stake: bet.stake, legs: bet.legs,
      status: 'pending', payout: 0,
    });
    state.counters.betsPlaced += 1;
    if (bet.legs.length > 1) state.counters.combinedPlaced += 1;
    for (const leg of bet.legs) {
      if (!state.counters.sportsBet.includes(leg.sport)) state.counters.sportsBet.push(leg.sport);
    }
  }
  state.balance = round2(state.balance - totalStake);
  state.stats.wagered = round2(state.stats.wagered + totalStake);
  selections.clear();
  saveState();
  renderAll();
  switchView('bets');
}

function renderBets() {
  $('#bets-empty').hidden = state.bets.length > 0;
  $('#bets').innerHTML = state.bets.map((bet) => `
    <article class="bet">
      <div class="bet-head">
        <strong>${bet.legs.length > 1 ? 'Combined bet' : 'Single'} · ${fmtA(bet.stake)}</strong>
        <span class="pill ${bet.status}">${bet.status}${bet.status === 'won' || bet.status === 'void' ? ` · ${fmtA(bet.payout)}` : ''}</span>
      </div>
      ${bet.legs.map((leg) => `<div class="leg">${escapeHtml(leg.label)} @ <strong>${escapeHtml(leg.oddsLabel)}</strong></div>`).join('')}
      <div class="leg">Placed ${new Date(bet.placedAt).toLocaleString()}</div>
    </article>`).join('');
}

function renderTasks() {
  $('#tasks').innerHTML = TASKS.map((task) => {
    const [done, goal] = task.progress();
    const claimable = taskClaimable(task);
    const claimed = state.claimed[task.id];
    const label = claimable ? `Claim ${fmtA(task.reward)}`
      : claimed && !task.repeat ? 'Claimed'
      : done >= goal ? 'Done — come back later' : `${done} / ${goal}`;
    return `<article class="task">
      <div class="task-head"><strong>${escapeHtml(task.name)}</strong><span class="pill">${fmtA(task.reward)}</span></div>
      <div class="leg">${escapeHtml(task.desc)}</div>
      <div class="progress"><div style="width:${Math.min(100, (done / goal) * 100)}%"></div></div>
      <button class="claim" data-task="${task.id}" ${claimable ? '' : 'disabled'}>${label}</button>
    </article>`;
  }).join('');
  document.querySelectorAll('[data-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const task = TASKS.find((t) => t.id === btn.dataset.task);
      if (!task || !taskClaimable(task)) return;
      state.balance = round2(state.balance + task.reward);
      state.claimed[task.id] = task.repeat ? new Date().toISOString() : true;
      if (task.repeat === 'daily') state.claimed[task.id] = todayKey();
      saveState();
      renderAll();
    });
  });
}

function renderStats() {
  const settled = state.bets.filter((b) => b.status === 'won' || b.status === 'lost');
  const won = state.bets.filter((b) => b.status === 'won').length;
  const cards = [
    ['Balance', fmtA(state.balance)],
    ['Nominal value', `$${(state.balance / 10).toFixed(2)}`],
    ['Total wagered', fmtA(state.stats.wagered)],
    ['Total returned', fmtA(state.stats.returned)],
    ['Profit / loss', fmtA(state.stats.returned - state.stats.wagered)],
    ['Bets placed', state.counters.betsPlaced],
    ['Win rate', settled.length ? `${Math.round((won / settled.length) * 100)}%` : '—'],
    ['Biggest win (profit)', fmtA(state.stats.biggestWin)],
  ];
  $('#stats').innerHTML = cards.map(([k, v]) =>
    `<div class="stat-card"><small>${k}</small><strong>${v}</strong></div>`).join('');
}

function renderAll() {
  renderWallet(); renderFilters(); renderMatches(); renderSlip();
  renderBets(); renderTasks(); renderStats();
}

// ------------------------------------------------------------- wiring
function switchView(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  for (const view of ['matches', 'bets', 'coins', 'stats']) {
    $(`#view-${view}`).hidden = view !== name;
  }
}
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => switchView(tab.dataset.view));
});
$('#refresh').addEventListener('click', loadData);
$('#slip-clear').addEventListener('click', () => { selections.clear(); renderMatches(); renderSlip(); });
$('#stake').addEventListener('input', renderSlip);
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', renderSlip));
document.querySelectorAll('[data-chip]').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('#stake').value = btn.dataset.chip === 'all' ? Math.floor(state.balance) : btn.dataset.chip;
    renderSlip();
  });
});
$('#place-bet').addEventListener('click', placeBet);
$('#reset').addEventListener('click', () => {
  if (confirm('Reset balance, bets, tasks and stats? This cannot be undone.')) {
    state = defaultState();
    selections.clear();
    saveState();
    renderAll();
  }
});

loadData();
