// Headless bot tournament: runs the real engine (js/engine.js) with bots in every seat on a virtual clock.
//   node tools/sim.js [games] [--seed=N] [--low] [--rule=key=value …]
// Prints win rates per level for a 4-player table (one bot of each level) and for head-to-head pairings.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const args = process.argv.slice(2);
const GAMES = +(args.find(a => /^\d+$/.test(a)) || 300);
const seedArg = args.find(a => a.startsWith('--seed='));
const rules = {};
if (args.includes('--low')) rules.low = true;
args.filter(a => a.startsWith('--rule=')).forEach(a => {
  const [k, v] = a.slice(7).split('=');
  rules[k] = v === 'true' ? true : v === 'false' ? false : +v;
});

// ---- a sandbox with a virtual clock and a seeded Math.random ----
function makeWorld(seed) {
  let now = 1e12;
  let q = [];
  let nextId = 1;
  const setTimeout = (fn, ms) => { const id = nextId++; q.push({ id, at: now + (ms || 0), fn }); return id; };
  const clearTimeout = id => { q = q.filter(t => t.id !== id); };
  const ctx = vm.createContext({ setTimeout, clearTimeout, console, Date: { now: () => now } });
  let s = seed >>> 0 || 1;
  ctx.__rand = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  vm.runInContext('Math.random = __rand;', ctx);
  for (const f of ['cards.js', 'bots.js', 'engine.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', f), 'utf8'), ctx, { filename: f });
  }
  const Engine = vm.runInContext('Engine', ctx);
  function run(limit = 200000) {
    let n = 0;
    while (q.length && n++ < limit) {
      q.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = q.shift();
      now = t.at;
      t.fn();
    }
    return n < limit;
  }
  return { Engine, run };
}

function playGame(world, levels) {
  const { Engine, run } = world;
  Engine.create('seat-0', 'Seat 0');
  const S = Engine.state;
  Object.assign(S.players[0], { bot: true, level: levels[0], forgot: [] });
  for (let i = 1; i < levels.length; i++) Engine.addBot(levels[i]);
  for (const k in rules) Engine.setRule(k, rules[k]);
  Engine.startGame();
  const rounds = [];
  for (let guard = 0; guard < 200; guard++) {
    if (!run()) throw new Error('game stalled (timer limit)');
    if (S.phase === 'roundEnd') { rounds.push(S.results.rows.map(r => r.add)); Engine.nextRound(); continue; }
    if (S.phase === 'gameEnd') {
      rounds.push(S.results.rows.map(r => r.add));
      return { winners: S.results.winners.map(id => S.players.findIndex(p => p.id === id)), rounds, totals: S.players.map(p => p.total) };
    }
    throw new Error('stuck in phase ' + S.phase + ' step ' + S.step);
  }
  throw new Error('game did not end');
}

function tournament(name, lineup, games, seed) {
  const world = makeWorld(seed);
  const wins = {}, rs = {}, rn = {}, calls = {};
  lineup.forEach(l => { wins[l] = 0; rs[l] = 0; rn[l] = 0; });
  let roundsTotal = 0;
  for (let g = 0; g < games; g++) {
    // rotate seats so no level always sits first
    const order = lineup.map((l, i) => lineup[(i + g) % lineup.length]);
    const r = playGame(world, order);
    r.winners.forEach(i => { wins[order[i]] += 1 / r.winners.length / lineup.filter(x => x === order[i]).length; });
    r.rounds.forEach(row => row.forEach((add, i) => { rs[order[i]] += add; rn[order[i]]++; }));
    roundsTotal += r.rounds.length;
  }
  const uniq = [...new Set(lineup)];
  console.log(`\n${name}  (${games} games, ${(roundsTotal / games).toFixed(1)} rounds/game)`);
  uniq.forEach(l => {
    const share = lineup.filter(x => x === l).length;
    console.log(`  ${l.padEnd(7)} win ${(100 * wins[l] * share / games).toFixed(1).padStart(5)}%   avg points/round ${(rs[l] / rn[l]).toFixed(2)}`);
  });
  return wins;
}

const seed = seedArg ? +seedArg.slice(7) : 12345;
console.log('Cabo bot simulation · rules:', Object.keys(rules).length ? JSON.stringify(rules) : 'defaults');
const t0 = Date.now();
tournament('4 players: one of each level', ['easy', 'normal', 'hard', 'expert'], GAMES, seed);
tournament('Head to head: expert vs hard', ['expert', 'hard'], GAMES, seed + 1);
tournament('Head to head: hard vs normal', ['hard', 'normal'], GAMES, seed + 2);
tournament('Head to head: normal vs easy', ['normal', 'easy'], GAMES, seed + 3);
tournament('3 players: expert vs two hard', ['expert', 'hard', 'hard'], GAMES, seed + 4);
console.log(`\ndone in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
