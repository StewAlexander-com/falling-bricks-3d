import { expect, test, type Page } from '@playwright/test';
import type { Object3D, Scene } from 'three';
import type { Renderer } from '../../src/render';
import type { Sim } from '../../src/sim';

declare global {
  interface Window {
    sim: Sim;
    renderer: Renderer;
  }
}

async function collide(page: Page) {
  await page.evaluate(() => {
    const sim = window.sim;
    sim.bricks.push({ ...sim.bricks[0], x: sim.ballX, y: 101, speed: 100, vx: 0, splitY: null });
  });
}

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error' && /THREE|GL_INVALID|shader/i.test(msg.text())) errors.push(msg.text());
  });
  await page.goto('./?debug&level=4');
  await page.waitForFunction(() => !!window.sim);
  // Include initialization and interaction failures in the test result.
  runtimeErrors.set(page, errors);
});

const runtimeErrors = new WeakMap<Page, string[]>();
test.afterEach(async ({ page }) => expect(runtimeErrors.get(page)).toEqual([]));

test('steer, earn a player, survive the handoff and finish the run', async ({ page, isMobile, browserName }, info) => {
  const press = async (id: string) => {
    const button = page.locator(id);
    if (isMobile) await button.tap();
    else await button.click();
  };
  await press('#btn-play');
  // Keep random hazards out of this scripted handoff. The planted hits
  // below still go through normal movement, collision and scoring.
  await page.evaluate(() => {
    const sim = window.sim;
    sim.bricks = [{ ...sim.bricks[0], y: 800, speed: 1, splitY: null }];
    Object.assign(sim, { nextRandomT: Infinity });
  });
  const players = page.locator('#hud-players');
  await expect(players).toHaveText('1');
  const { width, height } = page.viewportSize()!;
  let previousRight = 0;
  for (const id of ['hud-score', 'hud-level', 'hud-best', 'hud-players', 'btn-pause']) {
    const readout = page.locator('#' + id);
    await expect(readout).toBeVisible();
    const box = (await readout.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(previousRight);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    previousRight = box.x + box.width;
  }

  const startX = await page.evaluate(() => window.sim.ballX);
  if (!isMobile) {
    await page.keyboard.down('ArrowRight');
    try { await page.waitForFunction(x => window.sim.ballX > x + 5, startX); }
    finally { await page.keyboard.up('ArrowRight'); }
    await page.mouse.move(width * 0.35, height * 0.65);
    await page.waitForFunction(x => window.sim.ballX < x, startX);
  } else if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    const y = Math.round(height * 0.65);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 90, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 130, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForFunction(x => window.sim.ballX > x + 5, startX);
  } else {
    // Playwright supports native WebKit taps. Replay a drag sample while
    // the native contact is captured to exercise the same pointer handler.
    await page.evaluate(() => {
      const canvas = document.querySelector('canvas')!;
      canvas.addEventListener('pointerdown', e => {
        canvas.dispatchEvent(new PointerEvent('pointermove', {
          pointerId: e.pointerId, pointerType: 'touch', clientX: e.clientX + 40, clientY: e.clientY,
        }));
      }, { once: true });
    });
    await page.touchscreen.tap(90, Math.round(height * 0.65));
    await page.waitForFunction(x => window.sim.ballX > x + 5, startX);
  }

  await page.evaluate(() => { window.sim.score = 79.999; });
  await expect(players).toHaveText('2');
  await expect(page.locator('#hud-level')).toHaveText('5');
  await collide(page);
  await expect(players).toHaveText('1');
  await expect(page.locator('#banner')).toContainText('Next player');
  await press('#btn-pause');
  const paused = await page.evaluate(() => [window.sim.score, window.sim.shieldTime]);
  expect(paused[0]).toBeGreaterThanOrEqual(80);
  expect(paused[1]).toBeGreaterThan(0);
  await expect(page.locator('#btn-resume')).toBeVisible();
  expect(await page.evaluate(() => [window.sim.score, window.sim.shieldTime])).toEqual(paused);
  await press('#btn-resume');
  await info.attach('Protected handoff', { body: await page.screenshot(), contentType: 'image/png' });
  await page.waitForFunction(() => window.sim.shieldTime === 0);
  await collide(page);
  await expect(page.locator('#screen-over')).toBeVisible();
  await expect(page.locator('#over-level')).toHaveText('5');
  await expect(page.locator('#over-board li')).toHaveCount(1);
  await press('#btn-menu');
  await press('#btn-play');
  await expect(players).toHaveText('1');
});

test('render visible cast shadows and preserve the graphics setting', async ({ page, isMobile }, info) => {
  await page.locator('[data-open="settings"]').first().click();
  await page.locator('.seg label').filter({ hasText: isMobile ? 'Med' : 'High' }).click();
  await page.reload();
  await page.waitForFunction(() => !!window.renderer);
  expect(await page.evaluate(() => window.renderer.quality)).toBe(isMobile ? 'medium' : 'high');
  await page.locator('#btn-play').click();
  const pixels = await page.evaluate(() => {
    const { renderer, sim } = window;
    const gl = renderer.gl.getContext();
    // Compare the same frame twice. Disabling shadows on the second draw
    // isolates shadow contribution from motion, lights and device colour.
    sim.bricks[0].x = 115;
    sim.bricks[0].y = 440;
    renderer.update(sim, 0);
    function sample() {
      renderer.render();
      const data = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return data;
    }
    const shadowed = sample();
    const casters: Object3D[] = [];
    const { scene } = renderer as unknown as { scene: Scene };
    scene.traverse(object => {
      if ('isInstancedMesh' in object && object.castShadow) {
        casters.push(object);
        object.castShadow = false;
      }
    });
    const lit = sample();
    for (const caster of casters) caster.castShadow = true;
    renderer.render();
    let darker = 0;
    for (let i = 0; i < lit.length; i += 4) {
      if (lit[i] + lit[i + 1] + lit[i + 2] - shadowed[i] - shadowed[i + 1] - shadowed[i + 2] > 12) darker++;
    }
    return { darker, drawCalls: renderer.gl.info.render.calls, contextLost: gl.isContextLost() };
  });
  expect(pixels.contextLost).toBe(false);
  expect(pixels.darker).toBeGreaterThan(12);
  expect(pixels.drawCalls).toBeGreaterThan(1);
  await info.attach('Shadow measurement', { body: JSON.stringify(pixels), contentType: 'application/json' });
  await expect(page.locator('#hud')).toHaveCSS('opacity', '1');
  await info.attach('Playfield', { body: await page.screenshot(), contentType: 'image/png' });
});
