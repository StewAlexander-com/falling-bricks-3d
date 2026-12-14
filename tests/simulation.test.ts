import assert from 'node:assert/strict';
import test from 'node:test';
import * as C from '../src/config';
import { Sim, VARIANTS, type Brick } from '../src/sim';

function obstacle(sim: Sim, y = C.BALL_Y): Brick {
  return { ...sim.bricks[0], x: sim.ballX, y, speed: 100, vx: 0, splitY: null };
}

test('award exactly one player on entry to levels 5, 10 and 15', () => {
  const sim = new Sim();
  sim.reset('play');
  for (let level = 2; level <= 16; level++) {
    sim.score = (level - 1) * C.SCORE_PER_LEVEL - 0.001;
    sim.update(1 / 60);
    sim.update(1 / 60);
    assert.equal(sim.level, level);
    assert.equal(sim.players, 1 + Math.floor(level / 5));
  }
});

for (const variant of VARIANTS) {
  test(`${variant}: stacked hazards consume one player, then the shield absorbs contact`, () => {
    const sim = new Sim();
    sim.variant = variant;
    sim.startLevel = 5;
    sim.reset('play');
    sim.setBallX(135);
    const distant = obstacle(sim, C.FIELD_H);
    const hit = obstacle(sim);
    sim.bricks = [distant, hit, { ...hit }];
    const before = sim.score;
    sim.update(1 / 60);
    assert.equal(sim.mode, 'play');
    assert.equal(sim.level, 5);
    assert.equal(sim.ballX, 135);
    assert.equal(sim.players, 1);
    assert.ok(sim.score >= before && sim.score < before + 0.02);
    assert.ok(sim.bricks.includes(distant));
    assert.equal(sim.events.filter(e => e.type === 'respawn').length, 1);

    sim.setBallX(220);
    sim.update(1.9);
    sim.bricks.push(obstacle(sim));
    sim.update(1 / 60);
    assert.equal(sim.players, 1);
    assert.equal(sim.ballX, 220);
    sim.update(0.2);
    assert.equal(sim.shieldTime, 0);
    sim.bricks.push(obstacle(sim));
    sim.update(1 / 60);
    assert.equal(sim.players, 0);
    assert.equal(sim.mode, 'dead');
    assert.equal(sim.events.filter(e => e.type === 'death').length, 1);

    sim.startLevel = 1;
    sim.reset('play');
    assert.equal(sim.players, 1);
    assert.equal(sim.shieldTime, 0);
    assert.equal(sim.score, 0);
  });
}
