// bots.js — bot players at four levels. Bots decide only from `info`, the seat view the engine builds for
// them (engine.js → seatInfo): faces of cards this bot remembers, plus what everyone at the table can see.
// They never read the hidden state, so they can't cheat.
'use strict';

const BOT_LEVELS = ['easy', 'normal', 'hard', 'expert'];

const Bots = (() => {
  // forgetOwn / forgetOpp: chance per own turn to forget a remembered card in your / someone else's hand.
  // noise: how far off (in points) a remembered card can be judged. oppModel: reads opponents (what they kept,
  // what they know). mc: Cabo calls from sampled outcomes. snapP / snapMs: how often and how fast it snaps.
  const LEVELS = {
    easy:   { forgetOwn: .30, forgetOpp: .55, noise: 3,  oppModel: false, mc: false, snapP: .35, snapMs: [1700, 3200], blunder: .2,  smart: false },
    normal: { forgetOwn: .06, forgetOpp: .25, noise: 1,  oppModel: false, mc: false, snapP: .7,  snapMs: [1000, 2400], blunder: .05, smart: false },
    hard:   { forgetOwn: .02, forgetOpp: .10, noise: .5, oppModel: false, mc: false, snapP: .92, snapMs: [800, 1600],  blunder: 0,   smart: true },
    expert: { forgetOwn: 0,   forgetOpp: 0,   noise: 0,  oppModel: true,  mc: true,  snapP: 1,   snapMs: [450, 900],   blunder: 0,   smart: true },
  };
  const level = l => LEVELS[l] || LEVELS.normal;

  // Stable pseudo-random numbers per (bot, card), so a misjudged card stays misjudged the same way
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; }
  const gauss = (a, b) => Math.sqrt(-2 * Math.log(a || 1e-9)) * Math.cos(2 * Math.PI * b);

  function ctx(I) {
    const L = level(I.level);
    const R = I.settings;
    const val = code => cardValue(code, R);
    const poolVals = I.pool.map(val);
    const mu = poolVals.length ? poolVals.reduce((a, b) => a + b, 0) / poolVals.length : 6;
    const me = I.players.find(p => p.me);
    const opps = I.players.filter(p => !p.me);
    const noise = id => L.noise ? L.noise * gauss(hash(I.me + ':' + id), hash(id + ':' + I.me)) : 0;
    const condMean = ub => { const v = poolVals.filter(x => x <= ub); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : mu; };
    // Estimated value of a card in someone's hand
    const est = (c, owner) => {
      if (c.face) return val(c.face) + noise(c.id);
      if (L.oppModel) {
        if (c.ub != null) return condMean(c.ub);
        if (owner !== me && c.ownerKnows) return mu - 1.2; // a card its owner knows and kept tends to be low
      }
      return mu;
    };
    const handEst = p => p.hand.reduce((a, c) => a + est(c, p), 0);
    const unknownOwn = me.hand.filter(c => !c.face);
    const turnsEach = I.turnCount / I.players.length;
    return { L, R, val, poolVals, mu, me, opps, est, handEst, unknownOwn, turnsEach, info: !I.cabo };
  }

  // Remembered own card with this rank that could be snapped once a card of that rank lands on the pile
  function snapBonus(C, I, rank, exceptId) {
    if (!I.settings.snap || !C.L.smart) return 0;
    let best = 0;
    C.me.hand.forEach(c => { if (c.face && c.id !== exceptId && cardRank(c.face) === rank) best = Math.max(best, C.val(c.face)); });
    return best;
  }

  // Kamikaze: four known cards Queen, Queen and both black Kings
  function kamiHand(C, I, replaceId, code) {
    if (!I.settings.kamikaze || !C.L.smart || C.me.hand.length !== 4) return false;
    const faces = C.me.hand.map(c => (c.id === replaceId ? code : c.face));
    return faces.every(Boolean) && isKamikaze(faces);
  }
  function kamiDelta(C, I, replaceId, code) {
    const before = kamiHand(C, I, null, null), after = kamiHand(C, I, replaceId, code);
    return after && !before ? 40 : before && !after ? -40 : 0;
  }

  // Best own slot to put a card into, and the gain in points
  function bestSwap(C, I, code) {
    const v = C.val(code);
    let best = null;
    C.me.hand.forEach(c => {
      const old = C.est(c, C.me);
      let g = old - v + (c.face ? snapBonus(C, I, cardRank(c.face), c.id) : 0) + kamiDelta(C, I, c.id, code);
      if (!c.face && C.info) g += 0.3; // the slot becomes a card we know
      if (!best || g > best.g) best = { c, g };
    });
    return best;
  }

  // Blind swap plan: our worst card for their best one
  function swapPlan(C, I, ownPick, oppPick) {
    const own = ownPick ? C.me.hand.find(c => c.id === ownPick.id) : null;
    const mine = own ? [own] : C.me.hand;
    const theirs = [];
    C.opps.forEach(o => { if (!o.locked) o.hand.forEach(c => theirs.push({ c, o })); });
    let best = null;
    mine.forEach(m => theirs.forEach(t => {
      let g = C.est(m, C.me) - C.est(t.c, t.o) + kamiDelta(C, I, m.id, t.c.face || null);
      if (!best || g > best.g) best = { m, t, g };
    }));
    return best;
  }

  function actionGain(C, I, code) {
    const kind = cardAction(code, I.settings);
    if (!kind) return 0;
    if (!C.L.smart) return kind === 'peek' || kind === 'spy' ? 0.8 : 0.5;
    if (kind === 'peek') return C.info && C.unknownOwn.length ? 1.4 : 0;
    if (kind === 'spy') return C.info && C.opps.some(o => o.hand.some(c => !c.face)) ? (C.L.oppModel ? 1 : 0.6) : 0;
    const plan = swapPlan(C, I);
    if (!plan) return 0;
    return kind === 'king' ? Math.max(0, plan.g) + 1 : Math.max(0, plan.g) * 0.85;
  }

  // ---------- Cabo ----------
  function caboChance(C, I, samples = 160) {
    const unknown = [];
    I.players.forEach(p => p.hand.forEach(c => { if (!c.face) unknown.push({ c, p }); }));
    unknown.sort((a, b) => (a.c.ub == null) - (b.c.ub == null)); // constrained cards first
    let ok = 0;
    for (let s = 0; s < samples; s++) {
      const pool = C.poolVals.slice();
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      const sums = new Map(I.players.map(p => [p.id, p.hand.reduce((a, c) => a + (c.face ? C.val(c.face) : 0), 0)]));
      unknown.forEach(({ c, p }) => {
        let k = 0;
        if (c.ub != null) { const j = pool.findIndex(x => x <= c.ub); if (j >= 0) k = j; }
        else if (p !== C.me && c.ownerKnows && pool[0] > 9 && pool.length > 1 && Math.random() < 0.6) k = 1;
        const v = pool.length ? pool.splice(k, 1)[0] : C.mu;
        sums.set(p.id, sums.get(p.id) + v);
      });
      let mine = sums.get(C.me.id);
      let rival = Infinity;
      C.opps.forEach(o => {
        let v = sums.get(o.id) - Math.random() * 3.5; // their last turn usually helps them a bit
        if (!I.settings.protect && Math.random() < 0.12) mine += 3 + Math.random() * 5; // or they dump a card on us
        rival = Math.min(rival, v);
      });
      if (mine <= rival) ok++;
    }
    return ok / samples;
  }

  function wantsCabo(C, I) {
    if (I.cabo) return false;
    const E = C.handEst(C.me);
    if (kamiHand(C, I, null, null)) return true;
    const T = C.turnsEach;
    if (T >= 12) return true; // never let a round run forever
    if (C.L.mc) {
      if (T < 1) return false;
      const R = I.settings;
      if (R.half && C.unknownOwn.length === 0 && C.me.total + E === R.target) return false; // let the exact hit happen
      const minOpp = Math.min(...C.opps.map(C.handEst));
      if (E > minOpp + 4 && T < 10) return false;
      const P = caboChance(C, I);
      let need = 0.7 - Math.min(0.12, T * 0.012);
      if (R.protect) need -= 0.04;
      if (C.me.total + E + R.penalty > R.target && C.me.total <= Math.min(...C.opps.map(o => o.total))) need += 0.12;
      return P >= need;
    }
    const minOpp = Math.min(...C.opps.map(C.handEst));
    const unk = C.unknownOwn.length;
    if (I.level === 'hard') {
      if (T < 1.5) return false;
      return (unk <= 1 && E <= 7 && E < minOpp - 1.5) || (T >= 8 && E <= 14 && E < minOpp);
    }
    if (I.level === 'easy') {
      const thr = 3 + Math.floor(hash(I.me + ':' + I.deal) * 12); // some rounds far too early, some far too late
      return T >= 1 && E <= thr;
    }
    // normal: the original bot's rule
    const urge = T >= 10 || (T >= 6 && E <= 16);
    return T >= 1.5 && (urge || ((E <= 5 || (E <= 9 && unk === 0 && T >= 2.5)) && unk <= 1));
  }

  // ---------- one decision ----------
  function step(I) {
    const C = ctx(I);
    const { L, me } = C;
    const rnd = n => Math.floor(Math.random() * n);
    const blunder = L.blunder && Math.random() < L.blunder;

    if (I.step === 'start') {
      if (wantsCabo(C, I)) return { t: 'cabo' };
      if (I.top && me.hand.length && !blunder) {
        const sw = bestSwap(C, I, I.top);
        if (L.smart) {
          let deckGain = 0;
          I.pool.forEach(code => { const b = bestSwap(C, I, code); deckGain += Math.max(b ? b.g : 0, actionGain(C, I, code) + snapBonus(C, I, cardRank(code), null)); });
          deckGain /= Math.max(1, I.pool.length);
          if (sw && sw.g > deckGain + 0.2) return { t: 'draw', from: 'discard' };
        } else {
          const tv = C.val(I.top);
          const known = me.hand.filter(c => c.face);
          const worst = known.reduce((w, c) => (!w || C.est(c, me) > C.est(w, me) ? c : w), null);
          if (tv <= 2 && (C.unknownOwn.length || (worst && C.est(worst, me) > tv + 2))) return { t: 'draw', from: 'discard' };
          if (tv <= 5 && worst && C.est(worst, me) >= tv + 5) return { t: 'draw', from: 'discard' };
        }
      }
      return { t: 'draw', from: 'deck' };
    }

    if (I.step === 'drawn') {
      const d = I.drawn;
      const code = d.face;
      if (blunder) return d.from === 'discard' ? { t: 'swap', slot: me.hand[rnd(me.hand.length)].slot } : (Math.random() < .5 ? { t: 'discard' } : { t: 'swap', slot: me.hand[rnd(me.hand.length)].slot });
      const sw = bestSwap(C, I, code);
      if (d.from === 'discard') return sw ? { t: 'swap', slot: sw.c.slot } : { t: 'discard' };
      if (L.smart) {
        const keep = actionGain(C, I, code) + snapBonus(C, I, cardRank(code), null);
        return sw && sw.g > keep ? { t: 'swap', slot: sw.c.slot } : { t: 'discard' };
      }
      const v = C.val(code);
      const known = me.hand.filter(c => c.face);
      const worst = known.reduce((w, c) => (!w || C.est(c, me) > C.est(w, me) ? c : w), null);
      if (worst && C.est(worst, me) > v + 1) return { t: 'swap', slot: worst.slot };
      if (C.unknownOwn.length && v <= 5) return { t: 'swap', slot: C.unknownOwn[rnd(C.unknownOwn.length)].slot };
      return { t: 'discard' };
    }

    if (I.step === 'action') {
      const A = I.action;
      const oppCards = (forSwap) => { const out = []; C.opps.forEach(o => { if (forSwap && o.locked) return; o.hand.forEach(c => out.push({ c, o })); }); return out; };
      if (A.kind === 'peek') {
        if (!C.info && L.smart) return { t: 'skip' };
        const u = C.unknownOwn.slice().sort((a, b) => (a.ub == null) - (b.ub == null) || 0);
        const pick = L.smart ? u.find(c => c.ub == null) || u[0] : u[rnd(u.length)];
        return pick ? { t: 'pick', owner: me.id, slot: pick.slot } : { t: 'skip' };
      }
      if (A.kind === 'spy') {
        if (!C.info && L.smart) return { t: 'skip' };
        const all = oppCards(false);
        const u = all.filter(x => !x.c.face);
        let pick = null;
        if (L.oppModel && u.length) {
          // look where it matters: the player closest to calling Cabo, and cards they kept (likely low: good swap targets)
          const score = x => -C.handEst(x.o) * 0.3 + (x.c.ub != null ? 2 : 0) + (x.c.ownerKnows ? 1 : 0) + Math.random() * 0.1;
          pick = u.reduce((b, x) => (!b || score(x) > score(b) ? x : b), null);
        } else pick = (u.length ? u : all)[rnd((u.length ? u : all).length)];
        return pick ? { t: 'pick', owner: pick.o.id, slot: pick.c.slot } : { t: 'skip' };
      }
      if (A.kind === 'swap') {
        if (!L.smart) {
          const known = me.hand.filter(c => c.face);
          const worst = known.reduce((w, c) => (!w || C.est(c, me) > C.est(w, me) ? c : w), null);
          const opp = oppCards(true);
          if (!opp.length) return { t: 'skip' };
          if (!A.own) return worst && C.est(worst, me) >= 8 ? { t: 'pick', owner: me.id, slot: worst.slot } : { t: 'skip' };
          const lowKnown = opp.filter(x => x.c.face).sort((a, b) => C.est(a.c, a.o) - C.est(b.c, b.o))[0];
          const x = lowKnown && C.est(lowKnown.c, lowKnown.o) < 8 ? lowKnown : opp[rnd(opp.length)];
          return { t: 'pick', owner: x.o.id, slot: x.c.slot };
        }
        const plan = swapPlan(C, I, A.own);
        if (!plan || plan.g <= 0.5) return { t: 'skip' };
        if (!A.own) return { t: 'pick', owner: me.id, slot: plan.m.slot };
        return { t: 'pick', owner: plan.t.o.id, slot: plan.t.c.slot };
      }
      if (A.kind === 'king') {
        if (A.decide) {
          const own = A.own.face && C.val(A.own.face), opp = A.opp.face && C.val(A.opp.face);
          let swap = opp < own;
          if (L.smart) { const k = kamiDelta(C, I, A.own.id, A.opp.face); if (k) swap = k > 0; }
          return { t: 'king', swap };
        }
        if (!A.own) {
          const known = me.hand.filter(c => c.face).sort((a, b) => C.est(b, me) - C.est(a, me));
          const worst = known[0];
          const pick = worst && C.est(worst, me) >= (L.smart ? C.mu + 1 : 7) ? worst : (C.unknownOwn[0] || worst);
          return pick ? { t: 'pick', owner: me.id, slot: pick.slot } : { t: 'skip' };
        }
        const opp = oppCards(true);
        if (!opp.length) return { t: 'skip' };
        const x = opp.reduce((b, y) => (!b || C.est(y.c, y.o) < C.est(b.c, b.o) ? y : b), null);
        return { t: 'pick', owner: x.o.id, slot: x.c.slot };
      }
    }
    return null;
  }

  return { step, level, LEVELS };
})();

if (typeof module !== 'undefined') module.exports = { Bots, BOT_LEVELS };
