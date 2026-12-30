// Lecture, mix, minuteur et démarrage : ce que l'app fait, pas ce qu'on entend
// (un antivirus peut vider les réponses .ogg/.wav).

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch } from './harness.mjs';

let page;

before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

const tap = async selector => {
  const p = await page.evaluate(selector => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
  await page.tap(p.x, p.y);
};
const state = () => page.evaluate(() => ({ on: app._activeIds().sort(), playing: app.isPlaying }));
/** Un mix en pause : l'état de l'app après un redémarrage. */
const pauseWith = (...ids) => page.evaluate(async ids => {
  ids.forEach(id => app._setActive(id, true));
  await app._setPlaying(false);
}, ids);

describe('en pause avec des sons sélectionnés', () => {
  test('allumer un autre son relance la lecture de tout le mix', async () => {
    await pauseWith('wind');
    await tap('.sound-row[data-id="rain"] .sound-icon');
    assert.deepEqual(await state(), { on: ['rain', 'wind'], playing: true });
    assert.deepEqual(await page.evaluate(() => ['rain', 'wind'].map(id => app.engine.entries.get(id).wanted)), [true, true]);
  });

  test('éteindre un son ne relance rien', async () => {
    await pauseWith('wind', 'rain');
    await tap('.sound-row[data-id="rain"] .sound-icon');
    assert.deepEqual(await state(), { on: ['wind'], playing: false });
  });

  test('un son éteint pendant le réveil du contexte audio ne démarre pas', async () => {
    await pauseWith('wind');
    const result = await page.evaluate(async () => {
      const real = app.engine.ensureContext;
      let wake;
      const waking = new Promise(resolve => { wake = resolve; });
      app.engine.ensureContext = async function () { await waking; return real.call(this); };
      const played = [];
      app._playSound = id => played.push(id);
      app._setActive('rain', true);
      app._setActive('rain', false);
      wake();
      await new Promise(resolve => setTimeout(resolve, 200));
      return { played, playing: app.isPlaying };
    });
    assert.deepEqual(result, { played: ['wind'], playing: true });
  });

  test('mettre en pause pendant ce réveil laisse l’app muette', async () => {
    await pauseWith('wind');
    const played = await page.evaluate(async () => {
      const real = app.engine.ensureContext;
      app.engine.ensureContext = async function () { await new Promise(r => setTimeout(r, 50)); return real.call(this); };
      const played = [];
      app._playSound = id => played.push(id);
      app._setPlaying(true);
      app._setPlaying(false);
      await new Promise(resolve => setTimeout(resolve, 200));
      return played;
    });
    assert.deepEqual(played, []);
  });

  test('choisir un mix lance la lecture', async () => {
    await pauseWith('wind');
    await page.evaluate(() => app._loadPreset({ id: 'x', name: 'Nuit', masterVol: 0.5, sounds: { rain: { active: true, volume: 0.07 } } }));
    assert.deepEqual(await state(), { on: ['rain'], playing: true });
  });

  test('le titre de section distingue sélection et lecture', async () => {
    const label = () => page.evaluate(() => document.getElementById('activeLabel').textContent);
    await pauseWith('wind');
    assert.equal(await label(), 'Sélection');
    await page.evaluate(() => app._setPlaying(true));
    assert.equal(await label(), 'En cours');
  });
});

test('la session média porte les noms affichés, pas les identifiants', async () => {
  await page.evaluate(() => { app._setActive('rain', true); app._setActive('summer-night', true); });
  assert.equal(await page.evaluate(() => navigator.mediaSession.metadata.title), 'Pluie + Nuit d’été');
});

test('prolonger le minuteur met à jour l’heure d’arrêt affichée', async () => {
  const [before, after, expected] = await page.evaluate(() => {
    app._startTimer(30, true);
    app._openTimerSheet();
    const shown = () => document.querySelector('.timer-status small').textContent;
    const before = shown();
    app._extendTimer(15);
    const at = new Date(app.timer.endAt).toLocaleTimeString('fr', { hour: '2-digit', minute: '2-digit' });
    return [before, shown(), at];
  });
  assert.notEqual(before, after);
  assert.ok(after.includes(expected), `${after} / ${expected}`);
});

test('remplacer un mix s’annule', async () => {
  const [original, replaced, restored, saved] = await page.evaluate(() => {
    app._setActive('rain', true);
    app._savePreset('Nuit');
    const [preset] = app.presets;
    const copy = () => JSON.stringify(preset);
    const original = copy();
    app._setActive('wind', true);
    app._overwriteMix(preset);
    const replaced = copy();
    document.getElementById('snackbarAction').click();
    return [original, replaced, copy(), JSON.stringify(JSON.parse(localStorage.blanket_presets)[0])];
  });
  assert.notEqual(replaced, original);
  assert.equal(restored, original);
  assert.equal(saved, original);
});

describe('volumes', () => {
  test('un réglage discret garde son niveau réel et occupe plus de curseur', async () => {
    await page.evaluate(() => localStorage.setItem('blanket_settings', JSON.stringify({
      masterVol: 0.43, sounds: { rain: { active: true, volume: 0.07 }, cafe: { active: true, volume: 0.04 } },
    })));
    // La page quittée réécrirait ses propres réglages.
    await page.evaluate(() => { app._saveJSON = () => {}; });
    await page.load({ keepStorage: true });
    const read = await page.evaluate(() => ({
      gain: app.engine.entries.get('rain').volume, slider: app.rows.rain.slider.value,
      master: app.engine.masterVolume, masterSlider: document.getElementById('masterVolume').value,
    }));
    assert.deepEqual(read, { gain: 0.07, slider: '26', master: 0.43, masterSlider: '66' });
  });

  test('le curseur général couvre exactement de 0 à 1', async () => {
    const levels = await page.evaluate(() => ['0', '50', '100'].map(v => {
      const el = document.getElementById('masterVolume');
      el.value = v;
      el.dispatchEvent(new Event('input'));
      return app.engine.masterVolume;
    }));
    assert.deepEqual(levels, [0, 0.25, 1]);
  });
});

test('quitter l’app avant la fin du chargement ne touche pas aux réglages enregistrés', async () => {
  const [during, after] = await page.evaluate(() => {
    const kept = '{"sounds":{"rain":{"active":true,"volume":0.9}}}';
    localStorage.setItem('blanket_settings', kept);
    app._restored = false;
    document.dispatchEvent(new Event('visibilitychange'));
    app._saveSettings();
    const during = localStorage.getItem('blanket_settings') === kept;
    app._restored = true;
    app._saveSettings();
    return [during, localStorage.getItem('blanket_settings') !== kept];
  });
  assert.deepEqual([during, after], [true, true]);
});

test('le démarrage normal autorise bien la sauvegarde', async () => {
  assert.equal(await page.evaluate(() => app._restored), true);
});
