// Gestes tactiles : barre du haut, curseurs de volume et bindSlider().
// Lancer avec : node --test "tests/pwa/*.test.mjs"
//
// On vérifie l'état de window.app et non le son : un antivirus peut vider les
// réponses .ogg/.wav, et le décodage n'a rien à voir avec les gestes.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, sleep } from './harness.mjs';

let page;

before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

/** Amène un son au milieu de l'écran et renvoie la position de son curseur. */
async function showSound(id, active) {
  await page.evaluate((id, active) => {
    if (app.states[id].active !== active) app._setActive(id, active);
    app.rows[id].row.scrollIntoView({ block: 'center' });
  }, id, active);
  await page.settle();           // repli de la barre du haut
  return page.evaluate(id => {
    const r = app.rows[id].slider.getBoundingClientRect();
    return { x: r.x + r.width * 0.75, y: r.y + r.height / 2 };
  }, id);
}

const readSound = id => page.evaluate(id => {
  const { slider, label } = app.rows[id];
  return {
    active: app.states[id].active,
    volume: app.states[id].volume,
    engine: app.engine.entries.get(id).volume,
    slider: Number(slider.value),
    fill: slider.style.getPropertyValue('--value'),
    label: label.textContent,
    chip: app._chipLabels.get(id)?.textContent ?? null,
    saved: JSON.parse(localStorage.blanket_settings ?? 'null')?.sounds[id]?.volume ?? null,
  };
}, id);

const scrollTop = () => page.evaluate(() => document.getElementById('scroll').scrollTop);
const activeIds = () => page.evaluate(() => app._activeIds());

/** Gain attendu pour une position de curseur : les pourcentages suivent sa racine. */
const gainAt = percent => (percent / 100) ** 2;

/** Tous les affichages et le moteur doivent raconter la même chose. */
function assertVolume(sound, percent) {
  assert.equal(sound.slider, percent);
  assert.equal(sound.fill, percent + '%');
  assert.equal(sound.label, percent + '%');
  assert.equal(sound.volume, gainAt(percent));
  assert.equal(sound.engine, gainAt(percent));
}

describe('barre du haut', () => {
  for (const id of ['timerBtn', 'moreBtn']) {
    test(`#${id} répond à toute position de défilement`, async () => {
      let at;
      for (const top of [0, 30, 60, 300, 99999]) {
        await page.evaluate(top => { document.getElementById('scroll').scrollTop = top; }, top);
        await sleep(300);        // repli animé de la barre
        at = await page.evaluate(id => {
          const button = document.getElementById(id);
          const r = button.getBoundingClientRect();
          const x = r.x + r.width / 2, y = r.y + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          return { x, y, reached: button.contains(hit), hit: hit?.tagName };
        }, id);
        assert.ok(at.reached, `#${id} recouvert par ${at.hit} à scrollTop = ${top}`);
      }
      // Et un vrai appui, tout en bas de la liste.
      await page.tap(at.x, at.y);
      assert.equal(await page.evaluate(() => app._stack.length), 1, 'appui perdu');
    });
  }
});

describe("curseur d'un son éteint", () => {
  test('un défilement qui y commence ne change rien', async () => {
    const at = await showSound('boat', false);
    const [before, top] = [await readSound('boat'), await scrollTop()];
    await page.swipe(at.x, at.y, 0, -150);
    assert.ok(await scrollTop() > top + 50, 'la liste doit défiler');
    assert.deepEqual(await activeIds(), []);
    assert.deepEqual(await readSound('boat'), before);
  });

  test('un appui franc bascule le son sans toucher au volume', async () => {
    const at = await showSound('boat', false);
    await page.tap(at.x, at.y);
    const sound = await readSound('boat');
    assert.equal(sound.active, true);
    assertVolume(sound, 50);
  });

  test("réglable au clavier sans allumer le son", async () => {
    await showSound('boat', false);
    await page.evaluate(() => app.rows.boat.slider.focus());
    await page.key('ArrowRight');
    await page.key('ArrowRight');
    const sound = await readSound('boat');
    assert.equal(sound.active, false);
    assertVolume(sound, 52);
    assert.equal(sound.saved, gainAt(52));
  });
});

describe("curseur d'un son actif", () => {
  for (const [name, dx, dy] of [['vers le haut', 0, -150], ['vers le bas', 0, 150], ['en biais', -25, -150]]) {
    test(`un défilement ${name} ne change pas le volume`, async () => {
      const at = await showSound('boat', true);
      const [before, top] = [await readSound('boat'), await scrollTop()];
      const during = [];
      await page.swipe(at.x, at.y, dx, dy, { onMove: async () => during.push(await readSound('boat')) });
      assert.ok(Math.abs(await scrollTop() - top) > 50, 'la liste doit défiler');
      assertVolume(before, 50);
      during.forEach(sound => assert.deepEqual(sound, before));
      assert.deepEqual(await readSound('boat'), before);
    });
  }

  test('un appui règle le volume et le sauvegarde', async () => {
    const at = await showSound('boat', true);
    await page.tap(at.x, at.y);
    const sound = await readSound('boat');
    assert.equal(sound.active, true);
    assertVolume(sound, 75);
    assert.equal(sound.chip, '75%');
    assert.equal(sound.saved, gainAt(75));
  });

  test('un glissement horizontal règle le volume en continu et le sauvegarde', async () => {
    const at = await showSound('boat', true);
    const during = [];
    await page.swipe(at.x, at.y, -100, 0, { onMove: async () => during.push((await readSound('boat')).engine) });
    const sound = await readSound('boat');
    assert.ok(sound.slider < 40, `volume final ${sound.slider}`);
    assertVolume(sound, sound.slider);
    assert.equal(sound.saved, sound.volume);
    assert.ok(new Set(during).size > 4, 'le moteur doit suivre le doigt');
  });
});

describe('volume changé par le code pendant que le doigt est posé', () => {
  // Chargement d'un mix, réinitialisation : le geste avorté ne doit pas l'écraser.
  for (const [name, dx, dy] of [['un défilement', 0, -150], ['une diagonale refusée', -60, -61]]) {
    test(`${name} garde la nouvelle valeur`, async () => {
      const at = await showSound('boat', true);
      await page.touch('touchStart', [at]);
      await sleep(50);
      await page.evaluate(() => {
        app.states.boat.volume = 0.3 ** 2;
        app.engine.setVolume('boat', 0.3 ** 2);
        app._renderRow('boat');
      });
      for (let i = 1; i <= 12; i++) {
        await page.touch('touchMove', [{ x: at.x + dx * i / 12, y: at.y + dy * i / 12 }]);
        await sleep(16);
      }
      await page.touch('touchEnd', []);
      await page.settle();
      assertVolume(await readSound('boat'), 30);
    });
  }
});

describe('second doigt sur un curseur actif', () => {
  // Un doigt posé ailleurs : celui du curseur n'est alors pas le pointeur principal.
  const resting = { x: 20, y: 640, id: 0 };

  for (const [name, dy] of [['un simple contact', 0], ['un mouvement vertical', -120]]) {
    test(`${name} ne transmet rien`, async () => {
      const at = await showSound('boat', true);
      const before = await readSound('boat');
      assertVolume(before, 50);
      await page.touch('touchStart', [resting]);
      await page.touch('touchStart', [resting, { ...at, id: 1 }]);
      await sleep(50);
      assert.deepEqual(await readSound('boat'), before, 'au contact');
      if (!dy) { await page.touch('touchCancel', []); await page.settle(); return; }
      for (let i = 1; i <= 8; i++) {
        await page.touch('touchMove', [resting, { x: at.x, y: at.y + dy * i / 8, id: 1 }]);
        await sleep(16);
      }
      assert.deepEqual(await readSound('boat'), before, 'pendant le mouvement');
      await page.touch('touchEnd', []);
      await page.settle();
      assert.deepEqual(await readSound('boat'), before, 'au relâchement');
    });
  }

  test('il peut quand même régler le volume horizontalement', async () => {
    const at = await showSound('boat', true);
    await page.touch('touchStart', [resting]);
    await page.touch('touchStart', [resting, { ...at, id: 1 }]);
    for (let i = 1; i <= 8; i++) {
      await page.touch('touchMove', [resting, { x: at.x - i * 12, y: at.y, id: 1 }]);
      await sleep(16);
    }
    await page.touch('touchEnd', []);
    await page.settle();
    const sound = await readSound('boat');
    assert.ok(sound.slider < 40, `volume final ${sound.slider}`);
    assertVolume(sound, sound.slider);
    assert.equal(sound.saved, sound.volume);
  });
});

describe('bindSlider', () => {
  /** Curseur isolé -100..100 dans la zone qui défile ; ses appels vont dans window.calls. */
  async function mountSlider() {
    await page.evaluate(() => {
      const slider = document.createElement('input');
      Object.assign(slider, { type: 'range', min: '-100', max: '100', className: 'm3-slider', id: 'probe' });
      slider.value = '0';
      document.getElementById('scroll').scrollTop = 0;
      document.querySelector('.now-playing').append(slider);
      window.calls = [];
      bindSlider(slider, {
        onInput: v => calls.push(['input', v]),
        onCommit: v => calls.push(['commit', v]),
      });
    });
    return page.evaluate(() => {
      const r = document.getElementById('probe').getBoundingClientRect();
      return { x: r.x + r.width * 0.75, y: r.y + r.height / 2 };
    });
  }

  const read = () => page.evaluate(() => {
    const slider = document.getElementById('probe');
    return { value: Number(slider.value), fill: slider.style.getPropertyValue('--value'), calls: window.calls };
  });

  test('--value est un pourcentage de la plage min..max', async () => {
    await mountSlider();
    assert.deepEqual(await read(), { value: 0, fill: '50%', calls: [] });
  });

  test("appui : rien avant le relâchement, puis un seul onInput et un seul onCommit", async () => {
    const { x, y } = await mountSlider();
    await page.touch('touchStart', [{ x, y }]);
    await sleep(100);
    assert.deepEqual(await read(), { value: 0, fill: '50%', calls: [] });
    await page.touch('touchEnd', []);
    await sleep(100);
    const { value, fill, calls } = await read();
    assert.ok(Math.abs(value - 50) <= 2, `valeur ${value}`);
    assert.equal(parseFloat(fill), (value + 100) / 2);
    assert.deepEqual(calls, [['input', value], ['commit', value]]);
  });

  test('défilement : aucun appel, valeur et --value rétablies', async () => {
    const { x, y } = await mountSlider();
    await page.swipe(x, y, 0, -120);
    const top = await scrollTop();
    assert.ok(top > 20, `la page doit défiler (scrollTop = ${top})`);
    assert.deepEqual(await read(), { value: 0, fill: '50%', calls: [] });
  });

  test('glissement annulé par le système : retour à la valeur initiale, sans validation', async () => {
    const { x, y } = await mountSlider();
    await page.touch('touchStart', [{ x, y }]);
    for (let i = 1; i <= 8; i++) {
      await page.touch('touchMove', [{ x: x - i * 8, y }]);
      await sleep(16);
    }
    assert.ok((await read()).calls.length > 1, 'le glissement doit être transmis');
    await page.touch('touchCancel', []);
    await sleep(100);
    const { value, fill, calls } = await read();
    assert.deepEqual([value, fill], [0, '50%']);
    assert.deepEqual(calls.at(-1), ['input', 0], "l'appelant doit revenir aussi à la valeur initiale");
    assert.ok(calls.every(([kind]) => kind === 'input'), 'rien ne doit être validé');
  });

  test('mouvement vertical de 12 px puis relâchement : défilement avorté, rien ne change', async () => {
    const { x, y } = await mountSlider();
    await page.swipe(x, y, 0, -12);
    assert.deepEqual(await read(), { value: 0, fill: '50%', calls: [] });
  });

  test('un tremblement de 4 px reste un appui', async () => {
    const { x, y } = await mountSlider();
    await page.swipe(x, y, 1, -4);
    const { value, calls } = await read();
    assert.ok(Math.abs(value - 50) <= 3, `valeur ${value}`);
    assert.deepEqual(calls, [['input', value], ['commit', value]]);
  });

  test('deux doigts sur le même curseur : le second ne transmet rien, même resté seul', async () => {
    const { x, y } = await mountSlider();
    const first = { x, y, id: 0 }, second = { x: x - 150, y, id: 1 };
    await page.touch('touchStart', [first]);
    await page.touch('touchStart', [first, second]);
    for (let i = 1; i <= 4; i++) {
      await page.touch('touchMove', [first, { ...second, x: second.x + i * 6 }]);
      await sleep(16);
    }
    assert.deepEqual((await read()).calls, []);
    await page.touch('touchEnd', [first]);      // seul le premier se lève
    await sleep(50);
    const { value, calls } = await read();
    assert.ok(Math.abs(value - 50) <= 2, `valeur ${value}`);
    assert.deepEqual(calls, [['input', value], ['commit', value]]);
    for (let i = 5; i <= 12; i++) {
      await page.touch('touchMove', [{ ...second, x: second.x + i * 6 }]);
      await sleep(16);
    }
    await page.touch('touchEnd', []);
    await page.settle();
    const after = await read();
    assert.equal(after.value, value);
    assert.deepEqual(after.calls, calls);
  });

  test('second doigt sur un curseur déjà à la valeur du premier : rien ne bouge', async () => {
    // Dans ce cas Chrome suit le second doigt et émet des input à sa position.
    const { x, y } = await mountSlider();
    await page.tap(x, y);
    const settled = await read();
    const first = { x, y, id: 0 }, second = { x: x - 150, y, id: 1 };
    await page.touch('touchStart', [first]);
    await page.touch('touchStart', [first, second]);
    for (let i = 1; i <= 8; i++) {
      await page.touch('touchMove', [first, { ...second, x: second.x + i * 6 }]);
      await sleep(16);
    }
    await page.touch('touchEnd', []);
    await page.settle();
    assert.deepEqual(await read(), settled);
  });

  test('un change tardif après annulation ne valide rien, et le geste suivant marche', async () => {
    const { x, y } = await mountSlider();
    await page.swipe(x, y, 0, -120);
    await page.evaluate(() => {
      document.getElementById('probe').dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('scroll').scrollTop = 0;
    });
    assert.deepEqual((await read()).calls, []);
    await page.settle();
    await page.tap(x, y);
    assert.deepEqual((await read()).calls.map(([kind]) => kind), ['input', 'commit']);
  });

  test('souris : transmission immédiate, validation au relâchement', async () => {
    const { x, y } = await mountSlider();
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    try {
      await page.mouse('mousePressed', x, y);
      await sleep(50);
      const pressed = await read();
      assert.deepEqual(pressed.calls, [['input', pressed.value]]);
      assert.notEqual(pressed.value, 0);
      await page.mouse('mouseReleased', x, y);
      await sleep(50);
      assert.deepEqual((await read()).calls, [['input', pressed.value], ['commit', pressed.value]]);
    } finally {
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    }
  });

  test('clavier : transmission et validation immédiates', async () => {
    await mountSlider();
    await page.evaluate(() => document.getElementById('probe').focus());
    await page.key('ArrowRight');
    assert.deepEqual(await read(), { value: 1, fill: '50.5%', calls: [['input', 1], ['commit', 1]] });
  });
});
