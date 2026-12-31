// Boucle des sons importés, marge de sortie, EQ 5 bandes et journal des coupures.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch } from './harness.mjs';

let page;
before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

const near = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message} : ${actual}, attendu ${expected} ± ${tolerance}`);

describe('boucle d’un son importé', () => {
  /**
   * Prépare un bruit de 30 s à cette enveloppe ([instant, niveau], …), puis joue
   * deux tours. Renvoie le niveau (dB, face au niveau médian) de chaque tranche de 0,1 s.
   */
  const loop = (envelope, { cut } = {}) => page.evaluate(async (envelope, cut) => {
    const R = 8000, N = 30 * R;
    const engine = new AudioEngine();
    engine.ctx = new OfflineAudioContext(1, R, R);
    const source = engine.ctx.createBuffer(1, N, R);
    const data = source.getChannelData(0);
    for (let i = 0, seed = 1; i < N; i++) {
      const t = i / R;
      const at = envelope.findIndex(([time]) => time > t);
      const [[t0, a], [t1, b]] = [envelope[at - 1], envelope[at]];
      seed = seed * 16807 % 2147483647;
      data[i] = (a + (b - a) * (t - t0) / (t1 - t0)) * 0.5 * (seed / 1073741823.5 - 1);
    }
    const { buffer, loopStart } = await engine._process(source, cut ?? 600, true);

    const seconds = buffer.duration * 2;
    const ctx = new OfflineAudioContext(1, Math.floor(seconds * R), R);
    const node = ctx.createBufferSource();
    Object.assign(node, { buffer, loop: true, loopStart, loopEnd: buffer.duration });
    node.connect(ctx.destination);
    node.start();
    const out = (await ctx.startRendering()).getChannelData(0);
    const levels = [];
    for (let i = 0; i + R / 10 <= out.length; i += R / 10) {
      let sum = 0;
      for (let j = i; j < i + R / 10; j++) sum += out[j] ** 2;
      levels.push(10 * Math.log10(sum / (R / 10) * 12 + 1e-12));
    }
    // La mise à niveau change la force, pas le contenu : on compare à un gain près.
    const middle = [...levels].sort((a, b) => a - b)[levels.length >> 1];
    levels.forEach((_, i) => { levels[i] -= middle; });
    const offset = Math.round(envelope[1][0] * R);
    let dot = 0, a2 = 0, b2 = 0;
    for (let i = 0; i < R; i++) { const a = out[i], b = data[i + offset]; dot += a * b; a2 += a * a; b2 += b * b; }
    const same = dot / Math.sqrt(a2 * b2) > 0.999;
    return { duration: buffer.duration, loopStart, levels, same };
  }, envelope, cut);

  test('fondu final et silences : plus de trou à la reprise', async t => {
    // 1 s de silence, le morceau, 5 s de fondu, 2 s de silence.
    const { levels, duration, loopStart } = await loop([[0, 0], [1, 0], [1.001, 1], [23, 1], [28, 0], [31, 0]]);
    t.diagnostic(`durée ${duration}, reprise à ${loopStart}, creux ${Math.min(...levels).toFixed(1)} dB`);
    assert.ok(Math.min(...levels) > -8, `creux de ${Math.min(...levels)} dB`);
    assert.ok(Math.max(...levels) < 2.5, `bosse de ${Math.max(...levels)} dB`);
  });

  test('le premier tour commence par le début du morceau, intact', async () => {
    assert.ok((await loop([[0, 1], [0, 1], [25, 1], [28, 0], [31, 0]])).same);
  });

  test('un fichier plein jusqu’aux deux bouts garde sa durée', async () => {
    const { duration, loopStart, levels } = await loop([[0, 1], [31, 1]]);
    assert.equal(duration, 30);
    near(loopStart, 0.08, 0.001, 'jointure');
    assert.ok(Math.min(...levels) > -2);
  });

  test('un morceau qui finit doucement ne perd que quelques secondes', async () => {
    const { duration } = await loop([[0, 1], [15, 1], [15.01, 0.05], [31, 0.05]]);
    assert.ok(duration >= 27, `reste ${duration} s sur 30`);
  });

  test('coupé à la durée maximale, il boucle aussi sans trou ; muet, il ne casse rien', async () => {
    const { duration, levels } = await loop([[0, 1], [31, 1]], { cut: 20 });
    near(duration, 20, 2, 'durée');
    assert.ok(Math.min(...levels) > -2);
    assert.equal((await loop([[0, 0], [31, 0]])).loopStart, 0);
  });
});

describe('moteur', () => {
  /** Vrai contexte, tampons constants déjà décodés, d'amplitude `peaks`. */
  const engineWith = peaks => page.evaluate(async peaks => {
    const engine = window.engine = new AudioEngine();
    engine.setMasterVolume(1);
    await engine.ensureContext();
    peaks.forEach((peak, i) => {
      engine.register('s' + i, {});
      const buffer = engine.ctx.createBuffer(1, 4800, 48000);
      buffer.getChannelData(0).fill(peak);
      Object.assign(engine.entries.get('s' + i), { buffer, peak });
      engine.setVolume('s' + i, 1);
    });
  }, peaks);
  const target = code => page.evaluate(code).then(() => page.evaluate(() => engine._headroomTarget ?? 1));

  test('la marge ne baisse que si la somme peut dépasser, et suit les réglages', async () => {
    await engineWith([1, 0.25]);
    try {
      near(await target(() => engine.play('s1')), 1, 1e-9, 'sans marge');
      near(await target(() => engine.play('s0')), 0.8, 1e-6, 'deux sons');
      near(await target(() => engine.setMasterVolume(0.8)), 1, 1e-9, 'sans marge');
      near(await target(() => engine.setMix('s0', { graphic: true, bands: [12, 0, 0, 0, 0] })), 1 / (0.8 * (10 ** 0.6 + 0.25)), 1e-6, 'EQ poussé');
      near(await target(() => engine.setMix('s0', { pan: 1 })), 1 / (0.8 * (Math.SQRT2 + 0.25)), 1e-6, 'balance à fond');
      near(await target(() => engine.stop('s0')), 1, 1e-9, 'sans marge');
    } finally { await page.evaluate(() => engine.ctx.close()); }
  });

  test('deux sons forts ne dépassent plus le maximum en sortie', async () => {
    await engineWith([1, 0.9]);
    try {
      const peak = await page.evaluate(async () => {
        const analyser = engine.ctx.createAnalyser();
        engine.headroom.connect(analyser);
        engine.play('s0'); engine.play('s1');
        const samples = new Float32Array(analyser.fftSize);
        let settled = 0;
        for (const end = performance.now() + 1500; performance.now() < end;) {
          await new Promise(resolve => setTimeout(resolve, 50));
          analyser.getFloatTimeDomainData(samples);
          settled = Math.max(...samples);
        }
        return settled;
      });
      near(peak, 1, 0.01, 'somme');
    } finally { await page.evaluate(() => engine.ctx.close()); }
  });

  test('chaque bande agit sur sa fréquence ; un seul EQ à la fois', async () => {
    const response = mix => page.evaluate(mix => {
      const engine = new AudioEngine();
      const ctx = engine.ctx = new OfflineAudioContext(1, 10, 48000);
      engine.master = ctx.createGain();
      const voice = engine._createVoice(ctx.createBuffer(1, 10, 48000), normalizeMix(mix));
      const total = GRAPHIC_FREQUENCIES.map(() => 0);
      for (const filter of Object.values(voice.eq).flat()) {
        const gain = new Float32Array(5);
        filter.getFrequencyResponse(new Float32Array(GRAPHIC_FREQUENCIES), gain, new Float32Array(5));
        gain.forEach((g, i) => { total[i] += 20 * Math.log10(g); });
      }
      return total;
    }, mix);
    for (let i = 0; i < 5; i++) {
      const bands = [0, 0, 0, 0, 0]; bands[i] = 12;
      (await response({ graphic: true, bands, low: -12 })).forEach((gain, at) => near(gain, bands[at], 2, `bande ${i}, à ${at}`));
    }
    near((await response({ low: 6, bands: [12, 12, 12, 12, 12] }))[2], 0, 1, 'bandes en réserve, sans effet');
  });

  test('changer d’EQ en lecture relie bien toute la chaîne', async () => {
    await engineWith([0.1]);
    try {
      const level = await page.evaluate(async () => {
        const analyser = engine.ctx.createAnalyser();
        engine.master.connect(analyser);
        engine.setMix('s0', { mid: 3 });
        await engine.play('s0');
        engine.setMix('s0', { graphic: true, bands: [0, 0, 5, 0, 0] });
        engine.setMix('s0', { bands: [0, 0, 5, 0, 0] });
        const { eq } = engine.entries.get('s0').voice;
        const samples = new Float32Array(analyser.fftSize);
        for (const end = performance.now() + 1500; performance.now() < end;) {
          await new Promise(resolve => setTimeout(resolve, 50));
          analyser.getFloatTimeDomainData(samples);
        }
        return { names: Object.keys(eq), level: samples.at(-1), gains: Object.values(eq).flat().map(f => Math.abs(f.gain.value) < 0.01) };
      });
      assert.deepEqual(level.names, ['simple', 'graphic']);
      near(level.level, 0.1, 0.002, 'niveau');
      assert.ok(level.gains.every(Boolean));
    } finally { await page.evaluate(() => engine.ctx.close()); }
  });

  test('le journal note un arrêt du son, pas une lecture normale', async () => {
    const log = await page.evaluate(() => {
      const engine = new AudioEngine();
      const ctx = engine.ctx = Object.assign(new EventTarget(), { state: 'running', currentTime: 0 });
      const { setInterval } = window;
      let tick;
      window.setInterval = fn => { tick = fn; };
      engine._watch();
      window.setInterval = setInterval;
      const { now } = performance;
      let real = 0;
      performance.now = () => real * 1000;
      const step = (r, a) => { real += r; ctx.currentTime += a; tick(); };
      step(30, 30); step(30, 29.99); step(30, 27.5); step(30, 30);
      ctx.state = 'suspended'; ctx.dispatchEvent(new Event('statechange')); step(500, 0);
      ctx.state = 'running'; ctx.dispatchEvent(new Event('statechange')); step(30, 30);
      performance.now = now;
      return JSON.parse(localStorage.blanket_audio_log).map(({ at, ...event }) => event);
    });
    assert.deepEqual(log, [{ stall: 2.5 }, { state: 'suspended' }, { state: 'running' }]);
  });
});

describe('EQ 5 bandes à l’écran', () => {
  const mix = () => page.evaluate(() => app.states.rain.mix);
  const saved = () => page.evaluate(() => JSON.parse(localStorage.blanket_settings).sounds.rain.mix);
  const centre = selector => page.evaluate(selector => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
  const choose = async n => {
    const { x, y } = await centre(`.mixer-panel [role="radio"]:nth-child(${n})`);
    await page.tap(x, y);
  };
  beforeEach(async () => {
    await page.evaluate(() => {
      app._setActive('rain', true);
      app._setMix('rain', { low: -6, mid: 2, high: 4 });
      app._openMixerSheet();
      app._openMixerRow('rain');
    });
    await page.settle();
  });

  test('part des réglages entendus, se règle à la poignée, et chaque EQ garde les siens', async () => {
    await choose(2);
    assert.deepEqual((await mix()).bands, [-6, -3, 2, 2, 4]);
    const { x, y } = await centre('[data-band="2"] .eq-thumb');
    await page.swipe(x, y, 0, -48);
    const { bands } = await mix();
    assert.ok(bands[2] > 8 && bands[2] <= 12, String(bands));
    assert.deepEqual(await saved(), await mix());
    assert.equal(await page.evaluate(() => document.querySelector('[data-band="2"] .eq-value').textContent), '+' + bands[2]);
    await choose(1);
    assert.deepEqual(await mix(), { pan: 0, low: -6, mid: 2, high: 4, bands });
    await choose(2);
    assert.deepEqual((await mix()).bands, bands);
  });

  test('un glissement à côté de la poignée ne dérègle rien', async () => {
    await choose(2);
    const before = await mix();
    const { x } = await centre('[data-band="4"] .eq-thumb');
    const { y } = await page.evaluate(() => document.querySelector('[data-band="4"] .eq-track').getBoundingClientRect().toJSON());
    await page.swipe(x, y + 150, 0, -80);
    assert.deepEqual(await mix(), before);
  });

  test('réinitialiser garde les 5 bandes à zéro, et s’annule', async () => {
    await choose(2);
    const before = await mix();
    await page.evaluate(() => document.querySelector('.mixer-reset').click());
    assert.deepEqual(await mix(), { pan: 0, low: 0, mid: 0, high: 0, bands: [0, 0, 0, 0, 0], graphic: true });
    assert.equal(await page.evaluate(() => document.querySelector('.mixer-reset').disabled), true);
    await page.evaluate(() => app._resetUndo.undo());
    assert.deepEqual(await mix(), before);
  });

  test('survit au rechargement et tient à 320 px dans les six langues', async () => {
    await choose(2);
    const before = await mix();
    await page.load({ keepStorage: true });
    assert.deepEqual(await mix(), before);
    await page.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 2, mobile: true });
    try {
      for (const lang of ['en', 'fr', 'es', 'de', 'pt', 'it']) {
        const overflow = await page.evaluate(lang => {
          app._setUi({ lang });
          app._applyLanguage();
          if (!app._mixer) app._openMixerSheet();
          app._openMixerRow('rain');
          const panel = document.querySelector('.mixer-panel');
          return [...panel.querySelectorAll('.segmented button, .eq-band')].some(e => e.scrollWidth > e.clientWidth + 1)
            || panel.scrollWidth > panel.clientWidth;
        }, lang);
        assert.equal(overflow, false, lang);
      }
    } finally {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    }
  });
});
