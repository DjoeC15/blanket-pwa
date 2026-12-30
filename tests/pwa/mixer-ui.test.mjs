// Feuille « Régler les sons » : réglages par son, sauvegarde, mix, synchronisation.
//
// Comme dans touch.test.mjs, on vérifie l'état de window.app et ce que reçoit le
// moteur, pas le son : un antivirus peut vider les réponses .ogg/.wav.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, sleep } from './harness.mjs';

const NEUTRAL = { pan: 0, low: 0, mid: 0, high: 0 };

let page;

before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

/** Active ces sons, puis ouvre la feuille d'un vrai appui sur le bouton. */
async function openSheet(...ids) {
  await page.evaluate(ids => ids.forEach(id => app._setActive(id, true)), ids);
  await tapOn('#mixerBtn');
  assert.equal(await page.evaluate(() => app._stack.length), 1, 'la feuille doit être ouverte');
}

/** Appuie au centre d'un élément, ou à `at` (0 à 1) de sa largeur. */
async function tapOn(selector, at = 0.5) {
  const p = await locate(selector, at);
  await page.tap(p.x, p.y);
}

const locate = (selector, at = 0.5) => page.evaluate(async (selector, at) => {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`${selector} introuvable`);
  if (el.closest('.sheet-body')) el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width * at, y: r.y + r.height / 2 };
}, selector, at);

const row = id => `.mixer-row[data-id="${id}"]`;
const toggle = id => `${row(id)} button[aria-expanded]`;
const band = (id, key) => `${row(id)} input[data-key="${key}"]`;
const resetButton = id => `${row(id)} .mixer-reset`;

const read = id => page.evaluate(id => {
  const r = document.querySelector(`.mixer-row[data-id="${id}"]`);
  return {
    state: app.states[id].mix,
    engine: { ...app.engine.entries.get(id).mix },
    saved: JSON.parse(localStorage.blanket_settings ?? 'null')?.sounds[id]?.mix ?? null,
    summary: r?.querySelector('.mixer-summary').textContent.replaceAll('\u00a0', ' ') ?? null,
    tinted: document.getElementById('mixerBtn').classList.contains('tuned'),
  };
}, id);

/** Le réglage est le même partout, sauvegarde comprise. */
async function assertMix(id, mix) {
  const { state, engine, saved } = await read(id);
  assert.deepEqual({ state, engine, saved }, { state: mix, engine: mix, saved: mix });
}

const setMix = (id, mix) => page.evaluate((id, mix) => { app._setMix(id, mix); app._saveSettings(); }, id, mix);
const openRows = () => page.evaluate(() =>
  [...document.querySelectorAll('.mixer-row [aria-expanded="true"]')].map(b => b.closest('.mixer-row').dataset.id));
const listed = () => page.evaluate(() => [...document.querySelectorAll('.mixer-row')].map(r => r.dataset.id));

describe('ouverture', () => {
  test('après défilement, le bouton ouvre la liste des sons actifs, repliés, dans l’ordre de l’accueil', async () => {
    await page.evaluate(() => { document.getElementById('scroll').scrollTop = 99999; });
    await page.settle();
    await openSheet('white-noise', 'rain', 'boat');
    assert.deepEqual(await listed(), ['rain', 'boat', 'white-noise']);
    assert.deepEqual(await openRows(), []);
    assert.equal(await page.evaluate(() => document.querySelector('.sheet-title').textContent), 'Régler les sons');
  });

  test('sans son actif, un message aide', async () => {
    await openSheet();
    assert.deepEqual(await listed(), []);
    assert.match(await page.evaluate(() => document.querySelector('.sheet-body').textContent), /Aucun son actif/);
  });

  test('un seul son déplié à la fois, sans perdre le focus', async () => {
    await openSheet('rain', 'boat');
    const press = id => page.evaluate(selector => {
      const button = document.querySelector(selector);
      button.focus();
      button.click();
      return document.activeElement === button;
    }, toggle(id));
    assert.ok(await press('rain'));
    assert.deepEqual(await openRows(), ['rain']);
    assert.ok(await press('boat'));
    assert.deepEqual(await openRows(), ['boat']);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.mixer-panel').length), 1);
    assert.ok(await press('boat'));
    assert.deepEqual(await openRows(), []);
  });
});

describe('réglages', () => {
  test('un glissement règle le moteur en direct et n’est sauvegardé qu’à la fin', async () => {
    await openSheet('rain');
    await tapOn(toggle('rain'));
    assert.equal((await read('rain')).tinted, false);
    const { x, y } = await locate(band('rain', 'high'), 0.66);
    const during = [];
    await page.swipe(x, y, -70, 0, { onMove: async () => during.push(await read('rain')) });
    assert.ok(new Set(during.map(d => d.engine.high)).size > 3, 'le moteur doit suivre le doigt');
    during.forEach(d => assert.equal(d.saved?.high ?? 0, 0, 'rien ne doit être sauvegardé pendant le geste'));
    const { state, summary, tinted } = await read('rain');
    assert.ok(state.high < -4 && Number.isInteger(state.high), `aigu ${state.high}`);
    await assertMix('rain', { ...NEUTRAL, high: state.high });
    assert.equal(summary, `Aigu −${-state.high}`);
    assert.equal(tinted, true);
  });

  test('bornes, pas, valeurs affichées et lues', async () => {
    await openSheet('rain');
    await tapOn(toggle('rain'));
    const probe = (key, value) => page.evaluate((selector, value) => {
      const slider = document.querySelector(selector);
      slider.value = value;
      slider.dispatchEvent(new Event('input'));
      slider.dispatchEvent(new Event('change'));
      return [Number(slider.value), slider.parentElement.querySelector('.mixer-value').textContent,
        slider.getAttribute('aria-valuetext')].map(v => String(v).replaceAll('\u00a0', ' '));
    }, band('rain', key), value);
    assert.deepEqual(await probe('low', -99), ['-12', '−12 dB', '−12 dB']);
    assert.deepEqual(await probe('mid', 99), ['6', '+6 dB', '+6 dB']);
    assert.deepEqual(await probe('high', 0), ['0', '0 dB', '0 dB']);
    assert.deepEqual(await probe('pan', 34), ['30', 'D 30', '30 % à droite']);
    assert.deepEqual(await probe('pan', -999), ['-100', 'G 100', '100 % à gauche']);
    await assertMix('rain', { pan: -1, low: -12, mid: 6, high: 0 });
    assert.equal((await read('rain')).summary, 'Grave −12 · Médium +6 · G 100');
    assert.deepEqual(await probe('pan', 0), ['0', '0', 'Au centre']);
  });

  test('le repère de zéro suit la plage, et chaque curseur offre 48 px au doigt', async () => {
    await openSheet('rain');
    await tapOn(toggle('rain'));
    const sliders = await page.evaluate(() => [...document.querySelectorAll('.mixer-row input')].map(s => ({
      key: s.dataset.key ?? 'volume', zero: parseFloat(s.style.getPropertyValue('--zero')), height: s.offsetHeight,
    })));
    assert.deepEqual(sliders.map(s => s.key), ['volume', 'low', 'mid', 'high', 'pan']);
    sliders.forEach(s => assert.ok(s.height >= 48, `${s.key} : ${s.height} px`));
    assert.ok(Math.abs(sliders[1].zero - 200 / 3) < 0.01, `zéro à ${sliders[1].zero} %`);
    assert.equal(sliders[4].zero, 50);
  });

  test('faire défiler la feuille depuis un curseur ne dérègle rien', async () => {
    await openSheet('rain', 'storm', 'wind', 'waves', 'stream', 'birds');
    await tapOn(toggle('rain'));
    const before = await page.evaluate(() => JSON.stringify(app._currentSounds()));
    for (const selector of [band('rain', 'mid'), `${row('wind')} .mixer-volume`]) {
      await page.evaluate(() => { document.querySelector('.sheet-body').scrollTop = 0; });
      const { x, y } = await locate(selector, 0.8);
      await page.swipe(x, y, 0, -150);
      const top = await page.evaluate(() => document.querySelector('.sheet-body').scrollTop);
      assert.ok(top > 40, `la feuille doit défiler (${top})`);
      assert.equal(await page.evaluate(() => JSON.stringify(app._currentSounds())), before);
    }
  });

  test('réinitialiser remet EQ et balance à zéro, pas le volume, et s’annule', async () => {
    const mix = { pan: -0.3, low: 2, mid: 0, high: -4 };
    await openSheet('rain');
    await setMix('rain', mix);
    await page.evaluate(() => app._setVolume('rain', 70));
    await tapOn(toggle('rain'));
    const disabled = () => page.evaluate(s => document.querySelector(s).disabled, resetButton('rain'));
    assert.equal(await disabled(), false);

    await page.evaluate(s => { const b = document.querySelector(s); b.focus(); b.click(); }, resetButton('rain'));
    await assertMix('rain', NEUTRAL);
    assert.equal(await disabled(), true);
    assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), toggle('rain')), true);
    assert.deepEqual(await page.evaluate(s => [app.states.rain.volume, Number(document.querySelector(s).value)],
      band('rain', 'high')), [0.7 ** 2, 0]);
    assert.equal((await read('rain')).summary, '');

    await page.settle();
    await tapOn('#snackbarAction');
    await assertMix('rain', mix);
    assert.equal(await disabled(), false);
    assert.deepEqual(await page.evaluate(selectors => selectors.map(s => Number(document.querySelector(s).value)),
      ['low', 'mid', 'high', 'pan'].map(key => band('rain', key))), [2, 0, -4, -30]);
  });

  test('un nouveau réglage après la réinitialisation retire l’annulation, qui l’écraserait', async () => {
    await openSheet('rain');
    await setMix('rain', { ...NEUTRAL, low: 2 });
    await tapOn(toggle('rain'));
    const offered = await page.evaluate((reset, slider) => {
      document.querySelector(reset).click();
      const shown = () => document.getElementById('snackbar').classList.contains('show') && Boolean(app._snackAction);
      const before = shown();
      const s = document.querySelector(slider);
      s.value = -5;
      s.dispatchEvent(new Event('input'));
      s.dispatchEvent(new Event('change'));
      document.getElementById('snackbarAction').click();
      return [before, shown()];
    }, resetButton('rain'), band('rain', 'high'));
    assert.deepEqual(offered, [true, false]);
    await assertMix('rain', { ...NEUTRAL, high: -5 });
  });
});

describe('volume', () => {
  const volumes = () => page.evaluate(() => {
    const sheet = document.querySelector('.mixer-row[data-id="rain"]');
    const show = (slider, label) => [slider.value, slider.style.getPropertyValue('--value'), label.textContent].join(' ');
    return {
      home: show(app.rows.rain.slider, app.rows.rain.label),
      sheet: show(sheet.querySelector('.mixer-volume'), sheet.querySelector('.volume-label')),
      chip: app._chipLabels.get('rain').textContent,
      engine: app.engine.entries.get('rain').volume,
      saved: JSON.parse(localStorage.blanket_settings).sounds.rain.volume,
    };
  });
  const all = v => ({ home: `${v} ${v}% ${v}%`, sheet: `${v} ${v}% ${v}%`, chip: `${v}%`, engine: (v / 100) ** 2, saved: (v / 100) ** 2 });

  test('la feuille, la ligne et la pastille restent synchronisées dans les deux sens', async () => {
    await openSheet('rain');
    assert.deepEqual(await volumes(), all(50));
    await tapOn(`${row('rain')} .mixer-volume`, 0.8);
    const { engine } = await volumes();
    assert.ok(engine > 0.5, `volume ${engine}`);
    assert.deepEqual(await volumes(), all(Math.round(Math.sqrt(engine) * 100)));

    await page.evaluate(() => app.rows.rain.slider.focus());
    await page.key('Home');
    await page.key('ArrowRight');
    assert.deepEqual(await volumes(), all(1));
  });
});

describe('sauvegarde', () => {
  const mix = { pan: 0.4, low: -3, mid: 1, high: 5 };

  test('les réglages survivent au rechargement', async () => {
    await page.evaluate(() => app._setActive('rain', true));
    await setMix('rain', mix);
    await page.load({ keepStorage: true });
    await assertMix('rain', mix);
    await assertMix('boat', NEUTRAL);
    assert.equal((await read('rain')).tinted, true);
    // Seul un son actif teinte le bouton.
    await page.evaluate(() => app._setActive('rain', false));
    assert.equal((await read('rain')).tinted, false);
  });

  /** Recharge avec ces données ; la page quittée ne doit pas les écraser. */
  const reloadWith = async stored => {
    await page.evaluate(stored => {
      app._saveJSON = () => {};
      Object.entries(stored).forEach(([key, value]) => { localStorage[key] = JSON.stringify(value); });
    }, stored);
    await page.load({ keepStorage: true });
  };

  test('réglages anciens ou abîmés : l’app démarre et retombe sur le neutre', async () => {
    await reloadWith({
      blanket_presets: [null, 3, { id: 'x' }],
      blanket_settings: {
        masterVol: 'fort',
        sounds: {
          rain: { active: true, volume: 0.4 },
          storm: null,
          wind: { active: true, volume: 'x', mix: 'x' },
          waves: { active: 'oui', volume: -3, mix: { pan: 9, low: '4', mid: null, high: -99 } },
          inconnu: { active: true, volume: 1 },
        },
      },
    });
    const { states, master, presets } = await page.evaluate(() =>
      ({ states: app._currentSounds(), master: app.masterVol, presets: app.presets }));
    assert.deepEqual(states.rain, { active: true, volume: 0.4, mix: NEUTRAL });
    assert.deepEqual(states.storm, { active: false, volume: 0.25, mix: NEUTRAL });
    assert.deepEqual(states.wind, { active: true, volume: 0.25, mix: NEUTRAL });
    assert.deepEqual(states.waves, { active: true, volume: 0, mix: { ...NEUTRAL, pan: 1, high: -12 } });
    assert.equal(states.inconnu, undefined);
    assert.deepEqual([master, presets], [0.8, []]);
    await reloadWith({ blanket_presets: { a: 1 }, blanket_settings: 'rien' });
    assert.deepEqual(await page.evaluate(() => [app.presets, app._activeIds()]), [[], []]);
  });

  test('un mix enregistré garde ses réglages, même si on touche aux curseurs ensuite', async () => {
    await page.evaluate(() => app._setActive('rain', true));
    await setMix('rain', mix);
    await page.evaluate(() => app._savePreset('Nuit'));
    await setMix('rain', { ...NEUTRAL, low: 6 });
    await setMix('boat', { ...NEUTRAL, pan: -1 });
    const saved = () => page.evaluate(() => [app.presets[0].sounds.rain.mix, JSON.parse(localStorage.blanket_presets)[0].sounds.rain.mix]);
    assert.deepEqual(await saved(), [mix, mix]);

    await page.evaluate(() => app._loadPreset(app.presets[0]));
    await assertMix('rain', mix);
    await assertMix('boat', NEUTRAL);
    // Et le mix chargé ne doit pas être modifié par la suite.
    await setMix('rain', NEUTRAL);
    assert.deepEqual(await saved(), [mix, mix]);

    // « Remplacer par l'actuel ».
    const next = { ...NEUTRAL, high: -7 };
    await setMix('rain', next);
    await page.evaluate(() => app._overwriteMix(app.presets[0]));
    await setMix('rain', NEUTRAL);
    assert.deepEqual(await saved(), [next, next]);
  });

  test('charger un mix ancien remet les sons au neutre', async () => {
    await reloadWith({ blanket_presets: [{ id: 'a', name: 'Vieux', sounds: { rain: { active: true, volume: 0.3 } } }] });
    await page.evaluate(() => app._setActive('rain', true));
    await setMix('rain', mix);
    await setMix('wind', mix);
    await page.evaluate(() => app._loadPreset(app.presets[0]));
    await assertMix('rain', NEUTRAL);
    await assertMix('wind', NEUTRAL);
    assert.equal(await page.evaluate(() => app.states.rain.volume), 0.3);
  });
});

describe('sons qui changent, feuille ouverte', () => {
  test('la liste suit, le son déplié et le focus restent', async () => {
    await openSheet('rain', 'boat');
    await tapOn(toggle('boat'));
    await page.evaluate(s => {
      document.querySelector(s).focus();
      app._setActive('wind', true);
      app._setActive('rain', false);
    }, band('boat', 'mid'));
    assert.deepEqual(await listed(), ['wind', 'boat']);
    assert.deepEqual(await openRows(), ['boat']);
    assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), band('boat', 'mid')), true);
    await page.evaluate(() => { app._setActive('wind', false); app._setActive('boat', false); });
    assert.deepEqual(await listed(), []);
    assert.match(await page.evaluate(() => document.querySelector('.sheet-body').textContent), /Aucun son actif/);
    await page.evaluate(() => app._setActive('rain', true));
    assert.deepEqual([await listed(), await openRows()], [['rain'], []]);
  });

  test('un son importé supprimé disparaît, et l’annulation en attente ne casse rien', async () => {
    const id = await page.evaluate(async () => {
      await app._addCustomSound(new Blob(['x']), 'Mien', 'spa');
      return [...app.custom.keys()][0];
    });
    await openSheet('rain', id);
    await setMix(id, { ...NEUTRAL, pan: 1 });
    await tapOn(toggle(id));
    const result = await page.evaluate(async (id, reset) => {
      document.querySelector(reset).click();
      const undo = app._snackAction;
      const slider = document.querySelector('.mixer-volume');
      await app._deleteCustomSound(id);
      undo();
      slider.dispatchEvent(new Event('input'));
      return [id in app.states, app.engine.entries.has(id)];
    }, id, resetButton(id));
    assert.deepEqual(result, [false, false]);
    assert.deepEqual(await listed(), ['rain']);
  });
});

describe('langues', () => {
  test('mêmes clés et mêmes variables dans les six langues', async () => {
    const shape = await page.evaluate(() => Object.fromEntries(LANGUAGES.map(({ id }) => [id,
      Object.keys(I18N[id]).sort().map(key =>
        key + ' ' + (JSON.stringify(I18N[id][key]).match(/\{\w+\}/g) ?? []).sort().filter((v, i, a) => v !== a[i - 1]).join('')),
    ])));
    assert.equal(Object.keys(shape).length, 6);
    for (const id in shape) assert.deepEqual(shape[id], shape.en, id);
  });

  test('barre du haut et feuille tiennent à 320 et 360 px', async () => {
    await page.evaluate(() => {
      ['rain', 'summer-night', 'coffee-shop'].forEach(id => app._setActive(id, true));
      app._setMix('summer-night', { pan: -1, low: -12, mid: -12, high: -12 });
    });
    try {
      for (const width of [320, 360]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 780, deviceScaleFactor: 2, mobile: true });
        for (const lang of ['en', 'fr', 'es', 'de', 'pt', 'it']) {
          const problems = await page.evaluate(lang => {
            app.ui.lang = lang;
            app._applyLanguage();
            const found = [];
            const title = document.createRange();
            title.selectNodeContents(document.querySelector('.small-title'));
            if (title.getBoundingClientRect().right > document.getElementById('timerBtn').getBoundingClientRect().left) found.push('titre replié');
            if (document.getElementById('moreBtn').getBoundingClientRect().right > innerWidth) found.push('boutons');
            if (document.getElementById('mixerBtn').getAttribute('aria-label') !== t('tuneSounds')) found.push('libellé');
            app._openMixerSheet();
            const body = document.querySelector('.overlay:not(.closing) .sheet-body');
            body.querySelector('.mixer-row:nth-child(2) button').click();
            if (body.scrollWidth > body.clientWidth) found.push('feuille trop large');
            body.querySelectorAll('.sound-name, .mixer-name, .mixer-value, button, .volume-label').forEach(el => {
              if (el.scrollWidth > el.clientWidth) found.push('coupé : ' + el.textContent);
            });
            if (body.querySelector('.mixer-panel input').offsetWidth < 100) found.push('curseur trop court');
            app._closeTop();
            return found;
          }, lang);
          assert.deepEqual(problems, [], `${lang}, ${width} px`);
        }
      }
    } finally {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    }
  });
});
