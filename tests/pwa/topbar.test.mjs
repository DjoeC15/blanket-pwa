// Repli de la barre du haut au défilement. À part de touch.test.mjs pour tourner
// en parallèle : chaque point d'arrêt attend la fin de l'animation.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch } from './harness.mjs';

let page;

before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

describe('repli de la barre du haut', () => {
  // Replier la barre raccourcit le contenu de 56 px et peut faire reculer
  // scrollTop d'autant : elle ne doit pas se rouvrir pour cela, ni clignoter.
  const stops = Array.from({ length: 14 }, (_, i) => i * 10);

  /** S'arrête à `top` depuis `from`, puis compte les bascules jusqu'au calme. */
  const stopAt = (from, top) => page.evaluate(async (from, top) => {
    const scroll = document.getElementById('scroll');
    // Au calme : ni animation ni défilement pendant 5 images, sinon 500 ms au plus
    // (une barre qui clignote n'y arrive jamais).
    const calm = async () => {
      const end = performance.now() + 500;
      let last = null;
      for (let still = 0; still < 5 && performance.now() < end;) {
        await new Promise(requestAnimationFrame);
        const moving = scroll.scrollTop !== last || document.getElementById('topBar').getAnimations().length;
        last = scroll.scrollTop;
        still = moving ? 0 : still + 1;
      }
    };
    scroll.scrollTop = from;
    await calm();
    let flips = 0;
    const observer = new MutationObserver(records => { flips += records.length; });
    observer.observe(document.body, { attributeFilter: ['class'] });
    scroll.scrollTop = top;
    await calm();
    observer.disconnect();
    return { flips, top: scroll.scrollTop, compact: document.body.classList.contains('scrolled') };
  }, from, top);

  async function checkStops(from) {
    const states = [];
    for (const top of stops) {
      const state = await stopAt(from, top);
      assert.ok(state.flips <= 1, `${state.flips} bascules, arrêt à ${top} px depuis ${from}`);
      if (state.top === 0) assert.equal(state.compact, false, `barre repliée tout en haut (${top} depuis ${from})`);
      states.push(state);
    }
    return states;
  }

  test("se stabilise quel que soit le point d'arrêt", async () => {
    const down = await checkStops(0);
    assert.equal(down.at(-1).compact, true, 'la barre doit se replier');
    await checkStops(400);
  });

  test('se stabilise aussi quand un filtre raccourcit la liste', async () => {
    // On cale la hauteur de l'écran pour que la liste dépasse d'exactement `room`,
    // plus ou moins que les 56 px perdus au repli.
    for (const room of [30, 70, 110]) {
      await page.evaluate(() => {
        app._setFilter(document.querySelectorAll('#filters .chip')[1].dataset.filter);
        document.getElementById('scroll').scrollTop = 0;
      });
      await page.settle();
      const max = await page.evaluate(room => {
        const scroll = document.getElementById('scroll');
        Object.assign(scroll.style, { bottom: 'auto', height: '100px' });
        scroll.style.height = scroll.scrollHeight - room + 'px';
        return scroll.scrollHeight - scroll.clientHeight;
      }, room);
      assert.equal(max, room);
      for (const top of [20, 60, 70, 110, 999]) {
        const state = await stopAt(0, top);
        assert.ok(state.flips <= 1, `${state.flips} bascules à ${top} px, marge de ${room}`);
        if (state.top === 0) assert.equal(state.compact, false);
      }
    }
  });

  test('se rouvre quand un filtre ramène la liste en haut', async () => {
    assert.equal((await stopAt(0, 400)).compact, true);
    const state = await page.evaluate(async () => {
      const scroll = document.getElementById('scroll');
      scroll.style.height = '2000px';         // tout tient à l'écran
      app._setFilter(document.querySelectorAll('#filters .chip')[1].dataset.filter);
      await new Promise(resolve => setTimeout(resolve, 400));
      return { top: scroll.scrollTop, compact: document.body.classList.contains('scrolled') };
    });
    assert.deepEqual(state, { top: 0, compact: false });
  });
});
