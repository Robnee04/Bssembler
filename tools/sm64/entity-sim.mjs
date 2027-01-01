// Pure-JS mirror of the Stage 7 Tier 2 entity interaction rules used by
// gameplay-runtime.mjs. Deterministic, headless and independent of the
// browser; tests drive this with the generated entity tables.

export const ENTITY_RULES_DEFAULTS = Object.freeze({
  healthMax: 8,
  initialHealth: 8,
  initialLives: 3,
  invulnerabilityFrames: 30,
  heartHeal: 4,
  redCoinStarThreshold: 8,
  stompCoinReward: 1,
});

export function entityPickOverlap(player, record, pick) {
  return Math.abs(player.x - record.x) <= pick.radiusRaw
    && Math.abs(player.z - record.z) <= pick.radiusRaw
    && Math.abs(player.y - record.y) <= pick.heightRaw;
}

export function createEntitySim(tables, entityTypes, options = {}) {
  const rules = { ...ENTITY_RULES_DEFAULTS, ...options };
  const alive = {};
  for (const key of Object.keys(tables.tables)) {
    alive[key] = tables.tables[key].records.map(() => true);
  }
  const state = {
    rules,
    alive,
    health: rules.initialHealth,
    lives: rules.initialLives,
    invuln: 0,
    coins: 0,
    redCoins: 0,
    stars: 0,
    redStarActive: false,
    redStarCollected: false,
  };
  function reset() {
    for (const key of Object.keys(alive)) {
      for (let i = 0; i < alive[key].length; i++) alive[key][i] = true;
    }
    state.health = rules.initialHealth;
    state.lives = rules.initialLives;
    state.invuln = 0;
    state.coins = 0;
    state.redCoins = 0;
    state.stars = 0;
    state.redStarActive = false;
    state.redStarCollected = false;
  }
  function activeCount(key) {
    return alive[key].filter(Boolean).length;
  }
  function step(player, options2 = {}) {
    if (state.invuln > 0) state.invuln -= 1;
    const vy = options2.vy == null ? 0 : options2.vy;
    const falling = vy < 0;
    const onStompTop = (rec) => falling && player.y > rec.y;
    // Yellow coins.
    for (let i = 0; i < alive.yellowCoin.length; i++) {
      if (!alive.yellowCoin[i]) continue;
      const rec = tables.tables.yellowCoin.records[i];
      if (entityPickOverlap(player, rec, entityTypes.yellowCoin)) {
        alive.yellowCoin[i] = false;
        state.coins += 1;
      }
    }
    // Red coins.
    for (let i = 0; i < alive.redCoin.length; i++) {
      if (!alive.redCoin[i]) continue;
      const rec = tables.tables.redCoin.records[i];
      if (entityPickOverlap(player, rec, entityTypes.redCoin)) {
        alive.redCoin[i] = false;
        state.redCoins += 1;
        if (state.redCoins >= rules.redCoinStarThreshold) state.redStarActive = true;
      }
    }
    // Enemies: bob-omb, goomba.
    for (const key of ['bobomb', 'goomba']) {
      for (let i = 0; i < alive[key].length; i++) {
        if (!alive[key][i]) continue;
        const rec = tables.tables[key].records[i];
        if (!entityPickOverlap(player, rec, entityTypes[key])) continue;
        if (onStompTop(rec)) {
          alive[key][i] = false;
          state.coins += rules.stompCoinReward;
        } else if (state.invuln === 0) {
          state.health = Math.max(0, state.health - 1);
          state.invuln = rules.invulnerabilityFrames;
        }
      }
    }
    // Breakable boxes.
    for (let i = 0; i < alive.breakableBox.length; i++) {
      if (!alive.breakableBox[i]) continue;
      const rec = tables.tables.breakableBox.records[i];
      if (!entityPickOverlap(player, rec, entityTypes.breakableBox)) continue;
      if (!onStompTop(rec)) continue;
      alive.breakableBox[i] = false;
      if (rec.flags & 1) state.coins += 3;
      else if (rec.param === 1) state.coins += 3;
      else if (rec.param === 2) state.coins += 5;
    }
    // Pickups.
    for (let i = 0; i < alive.oneUp.length; i++) {
      if (!alive.oneUp[i]) continue;
      const rec = tables.tables.oneUp.records[i];
      if (entityPickOverlap(player, rec, entityTypes.oneUp)) {
        alive.oneUp[i] = false;
        state.lives += 1;
      }
    }
    for (let i = 0; i < alive.heart.length; i++) {
      if (!alive.heart[i]) continue;
      const rec = tables.tables.heart.records[i];
      if (entityPickOverlap(player, rec, entityTypes.heart)) {
        alive.heart[i] = false;
        state.health = Math.min(rules.healthMax, state.health + rules.heartHeal);
      }
    }
    // Direct stars.
    for (let i = 0; i < alive.star.length; i++) {
      if (!alive.star[i]) continue;
      const rec = tables.tables.star.records[i];
      if (entityPickOverlap(player, rec, entityTypes.star)) {
        alive.star[i] = false;
        state.stars += 1;
      }
    }
    // Hidden red-coin star.
    if (state.redStarActive && !state.redStarCollected && tables.hiddenRedCoinStar) {
      const rec = {
        x: tables.hiddenRedCoinStar.positionRawQ88[0],
        y: tables.hiddenRedCoinStar.positionRawQ88[1],
        z: tables.hiddenRedCoinStar.positionRawQ88[2],
      };
      if (entityPickOverlap(player, rec, entityTypes.star)) {
        state.redStarCollected = true;
        state.stars += 1;
      }
    }
    return state;
  }
  return { state, reset, step, activeCount };
}
