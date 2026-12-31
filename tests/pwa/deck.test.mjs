// Mode touches : les mêmes sons que la liste, en grosses touches.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch } from './harness.mjs';

let page;
before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

const tapOn = async selector => {
  const [x, y] = await page.evaluate(selector => {
    const el = document.querySelector(selector);
    if (selector.includes('sound-row')) el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  }, selector);
  await page.tap(x, y);
  await page.settle();
};
const key = id => `.deck .sound-row[data-id="${id}"]`;

describe('mode touches', () => {
  test('la grille montre tous les sons, importés compris, sans curseur', async () => {
    await tapOn('#deckBtn');
    const seen = await page.evaluate(() => {
      app._mountCustomSound({ id: 'custom_1', name: 'Un nom de chanson vraiment très long '.repeat(3), blob: new Blob(), icon: 'piano' });
      const rows = [...document.querySelectorAll('.deck .sound-row')];
      const boxes = rows.map(r => r.getBoundingClientRect());
      return {
        same: rows.length === Object.keys(app.states).length,
        sliders: rows.some(r => r.querySelector('.m3-slider').offsetParent),
        columns: new Set(boxes.map(b => Math.round(b.x))).size,
        small: boxes.some(b => b.width < 90 || b.height < 90),
        overflow: document.getElementById('scroll').scrollWidth > innerWidth,
      };
    });
    assert.deepEqual(seen, { same: true, sliders: false, columns: 3, small: false, overflow: false });
  });

  test('une touche commande le même son que la liste, volume et réglages compris', async () => {
    await page.evaluate(() => { app._setVolume('rain', 37); app._setMix('rain', { pan: 0.3 }); });
    await tapOn('#deckBtn');
    await tapOn(key('rain'));
    const state = () => page.evaluate(() => ({
      on: app.states.rain.active, playing: app.isPlaying, pan: app.states.rain.mix.pan,
      text: document.querySelector('.sound-row[data-id="rain"] .volume-label').textContent,
      saved: JSON.parse(localStorage.blanket_settings).sounds.rain.active,
    }));
    assert.deepEqual(await state(), { on: true, playing: true, pan: 0.3, text: '37%', saved: true });
    await tapOn('#deckBtn');
    assert.ok(await page.evaluate(() => app.isPlaying && !document.querySelector('.deck')), 'changer de vue ne coupe rien');
    await tapOn('#deckBtn');
    await tapOn(key('rain'));
    assert.equal((await state()).on, false);
  });

  test('le mode est gardé au redémarrage', async () => {
    await tapOn('#deckBtn');
    assert.deepEqual(await page.evaluate(() => [
      JSON.parse(localStorage.blanket_ui).deck, document.getElementById('deckBtn').getAttribute('aria-pressed'),
    ]), [true, 'true']);
    await page.load({ keepStorage: true });
    assert.ok(await page.evaluate(() => Boolean(document.querySelector('.deck'))));
  });

  test('les bruitages restent accessibles par le menu', async () => {
    await tapOn('#moreBtn');
    await page.evaluate(() => [...document.querySelectorAll('.popup-menu button')]
      .find(b => b.textContent.includes(t('soundboard'))).click());
    await page.settle();
    assert.ok(await page.evaluate(() => Boolean(app._board)));
  });

  test('textes dans les 6 langues', async () => {
    assert.ok(await page.evaluate(() => Object.values(I18N).every(l => l.deckMode && l['help.board.d'].includes('⋮'))));
  });
});
