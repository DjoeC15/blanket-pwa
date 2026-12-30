// Réglages par son du moteur : panoramique et EQ.
//
// Les sons sont des WAV générés, passés en `blob` : un antivirus peut vider les
// réponses .ogg/.wav, pas un blob.
//
// Niveaux et transitions se mesurent en branchant le moteur sur un
// OfflineAudioContext : ce sont les mêmes nœuds, mais on obtient chaque
// échantillon, à des instants exacts, sans dépendre de la charge du PC. Le cycle
// de vie des nœuds et un contrôle par AnalyserNode passent par le vrai contexte.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch } from './harness.mjs';

const LOW = 60, MID = 1000, HIGH = 10000;
const db = ratio => 20 * Math.log10(ratio);

let page;

before(async () => { page = await launch(); await page.load(); });
after(() => page?.close());
beforeEach(() => page.evaluate(installLab));

/** Installe window.lab dans la page. */
function installLab() {
  if (window.lab) return;
  const RATE = 48000;
  const lab = window.lab = { counts: {}, edges: new Map(), nextId: 0 };

  // Compte les nœuds créés dans le contexte observé (pas ceux du décodage) et
  // suit les connexions.
  for (const name of ['Gain', 'BufferSource', 'BiquadFilter', 'StereoPanner']) {
    const create = BaseAudioContext.prototype['create' + name];
    BaseAudioContext.prototype['create' + name] = function () {
      if (this === lab.ctx) lab.counts[name] = (lab.counts[name] ?? 0) + 1;
      return create.call(this);
    };
  }
  const { connect, disconnect } = AudioNode.prototype;
  AudioNode.prototype.connect = function (to, ...rest) {
    if (!lab.edges.has(this)) lab.edges.set(this, new Set());
    lab.edges.get(this).add(to);
    return connect.call(this, to, ...rest);
  };
  AudioNode.prototype.disconnect = function (...args) {
    if (args.length) lab.edges.get(this)?.delete(args[0]);
    else lab.edges.delete(this);
    return disconnect.apply(this, args);
  };
  /** Nœuds encore reliés, de près ou de loin, à `target` (lui exclu). */
  lab.upstream = target => {
    const seen = new Set([target]);
    for (let size = 0; size !== seen.size;) {
      size = seen.size;
      for (const [from, tos] of lab.edges) if ([...tos].some(to => seen.has(to))) seen.add(from);
    }
    seen.delete(target);
    return [...seen].map(node => node.constructor.name).sort();
  };

  /** WAV mono 16 bits de 2 s : somme de sinus d'amplitude 0,1. */
  lab.wav = freqs => {
    const n = RATE * 2;
    const view = new DataView(new ArrayBuffer(44 + n * 2));
    const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    text(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (const f of freqs) v += 0.1 * Math.sin(2 * Math.PI * f * i / RATE);
      view.setInt16(44 + i * 2, Math.round(v * 32767), true);
    }
    return new Blob([view.buffer], { type: 'audio/wav' });
  };

  /** Moteur neuf, avec un son « s » à plein volume (identifiant unique : cache PCM). */
  lab.engine = freqs => {
    const engine = new AudioEngine();
    const id = 's' + ++lab.nextId;
    engine.setMasterVolume(1);
    engine.register(id, { blob: lab.wav(freqs) });
    engine.setVolume(id, 1);
    return { engine, id };
  };

  /**
   * Rend `seconds` de son ; `steps` = [[instant, (engine, id) => …], …].
   * Renvoie [gauche, droite].
   */
  lab.render = async (freqs, seconds, steps) => {
    const { engine, id } = lab.engine(freqs);
    const ctx = new OfflineAudioContext(2, seconds * RATE, RATE);
    const resume = () => OfflineAudioContext.prototype.resume.call(ctx);
    ctx.resume = async () => {};       // le moteur ne doit pas relancer le rendu lui-même
    engine.ctx = ctx;
    engine.master = ctx.createGain();
    engine.master.connect(ctx.destination);
    lab.ctx = ctx;
    lab.counts = {};
    let failure = null;
    for (const [at, action] of steps) {
      if (at === 0) { await action(engine, id); continue; }
      ctx.suspend(at).then(() => action(engine, id)).catch(e => { failure = e; }).then(resume);
    }
    const out = await ctx.startRendering();
    if (failure) throw failure;
    return [out.getChannelData(0), out.getChannelData(1)];
  };

  /** Amplitude d'une fréquence sur [from, from + 0,5 s]. */
  lab.level = (samples, freq, from) => {
    const n = RATE / 2, start = Math.round(from * RATE);
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const a = 2 * Math.PI * freq * i / RATE;
      re += samples[start + i] * Math.cos(a);
      im += samples[start + i] * Math.sin(a);
    }
    return 2 * Math.hypot(re, im) / n;
  };
  lab.peak = (samples, from, to) => {
    let max = 0;
    for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) max = Math.max(max, Math.abs(samples[i]));
    return max;
  };
}

/** Niveaux établis { left, right } par fréquence, réglage posé avant ou pendant la lecture. */
const measure = (mix, { during = false } = {}) => page.evaluate(async (mix, during, freqs) => {
  const set = (engine, id) => engine.setMix(id, mix);
  const play = (engine, id) => engine.play(id);
  const steps = during ? [[0, play], [0.5, set]] : [[0, set], [0, play]];
  const [left, right] = await lab.render(freqs, 1.6, steps);
  const levels = samples => freqs.map(f => lab.level(samples, f, 1));
  let same = true;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) { same = false; break; }
  return { left: levels(left), right: levels(right), same, counts: lab.counts };
}, mix, during, [LOW, MID, HIGH]);

const near = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message} : ${actual}, attendu ${expected} ± ${tolerance}`);

describe('réglages', () => {
  const stored = mix => page.evaluate((mix, missing) => {
    const { engine, id } = lab.engine([1000]);
    // JSON ne sait pas porter NaN ni undefined.
    if (mix === 'NaN') mix = { pan: NaN, low: NaN, mid: undefined, high: 'fort' };
    if (missing) engine.setMix(id); else engine.setMix(id, mix);
    return { mix: engine.entries.get(id).mix, ctx: engine.ctx };
  }, mix ?? null, mix === undefined);

  test('bornés, complétés par le neutre, sans contexte audio', async () => {
    const neutral = { pan: 0, low: 0, mid: 0, high: 0 };
    assert.deepEqual(await page.evaluate(() => window.NEUTRAL_MIX), neutral);
    const cases = [
      [{ pan: -5, low: -40, mid: 40, high: 7 }, { pan: -1, low: -12, mid: 6, high: 6 }],
      [{ pan: 3 }, { ...neutral, pan: 1 }],
      [{ mid: -3.5 }, { ...neutral, mid: -3.5 }],
      ['NaN', neutral], [{ pan: null, low: '5', mid: {}, high: true }, neutral],
      [{}, neutral], [null, neutral], [undefined, neutral],
    ];
    for (const [given, expected] of cases) {
      assert.deepEqual(await stored(given), { mix: expected, ctx: null }, JSON.stringify(given));
    }
  });

  test('un réglage absent remet au neutre, un son inconnu est ignoré', async () => {
    assert.deepEqual(await page.evaluate(() => {
      const { engine, id } = lab.engine([1000]);
      engine.setMix(id, { pan: 1, low: 3 });
      engine.setMix(id);
      engine.setMix('inconnu', { pan: 1 });
      return [engine.entries.get(id).mix, engine.entries.size, { ...NEUTRAL_MIX }];
    }), [{ pan: 0, low: 0, mid: 0, high: 0 }, 1, { pan: 0, low: 0, mid: 0, high: 0 }]);
  });
});

describe('niveaux', () => {
  test('neutre : gauche et droite identiques, niveau de la source, aucun nœud de plus', async () => {
    for (const mix of [null, { pan: 0, low: 0, mid: 0, high: 0 }]) {
      for (const during of [false, true]) {
        const { left, same, counts } = await measure(mix, { during });
        assert.ok(same, 'gauche et droite doivent être identiques');
        left.forEach(level => near(db(level / 0.1), 0, 0.05, 'niveau (dB)'));
        assert.deepEqual(counts, { Gain: 1, BufferSource: 1 });
      }
    }
  });

  test('panoramique à fond : un seul côté, dans les deux sens', async t => {
    for (const during of [false, true]) {
      const hardLeft = await measure({ pan: -1 }, { during });
      const hardRight = await measure({ pan: 1 }, { during });
      t.diagnostic(`gauche ${hardLeft.left[1]} / ${hardLeft.right[1]}, droite ${hardRight.left[1]} / ${hardRight.right[1]}`);
      for (const [loud, quiet] of [[hardLeft.left, hardLeft.right], [hardRight.right, hardRight.left]]) {
        near(db(loud[1] / 0.1), 3.01, 0.05, 'côté sonore (dB)');
        assert.ok(quiet[1] < 1e-4, `côté muet : ${quiet[1]}`);
      }
      assert.deepEqual(hardLeft.counts, { Gain: 2, BufferSource: 1, StereoPanner: 1 });
    }
  });

  test('au centre, le panner inséré ne change pas le niveau', async t => {
    // Réglé puis ramené au centre en lecture : les nœuds restent en place.
    const levels = await page.evaluate(async () => {
      const [left, right] = await lab.render([1000], 2.2, [
        [0, (engine, id) => engine.play(id)],
        [0.8, (engine, id) => engine.setMix(id, { pan: -0.5 })],
        [1, (engine, id) => engine.setMix(id, {})],
      ]);
      // Mêmes échantillons de la boucle (1,92 s), avant et après.
      return { before: lab.level(left, 1000, 0.3), left: lab.level(left, 1000, 1.4),
        right: lab.level(right, 1000, 1.4), counts: lab.counts };
    });
    t.diagnostic(JSON.stringify(levels));
    assert.equal(levels.counts.StereoPanner, 1);
    near(db(levels.left / levels.before), 0, 0.05, 'gauche (dB)');
    near(db(levels.right / levels.before), 0, 0.05, 'droite (dB)');
  });

  test('chaque bande agit sur sa fréquence et peu sur les autres', async t => {
    for (const [index, band] of ['low', 'mid', 'high'].entries()) {
      for (const gain of [-12, 6]) {
        for (const during of [false, true]) {
          const { left, same, counts } = await measure({ [band]: gain }, { during });
          const change = left.map(level => db(level / 0.1));
          t.diagnostic(`${band} ${gain} dB : ${change.map(v => v.toFixed(2)).join(' / ')}`);
          change.forEach((value, i) => near(value, i === index ? gain : 0, 0.6, `${band} ${gain}, bande ${i}`));
          assert.ok(same);
          assert.deepEqual(counts, { Gain: 1, BufferSource: 1, BiquadFilter: 3 });
        }
      }
    }
  });
});

describe('transitions', () => {
  test('régler pendant la lecture ne fait ni saut ni trou', async t => {
    const result = await page.evaluate(async () => {
      const play = (engine, id) => engine.play(id);
      const [reference] = await lab.render([1000], 1.6, [[0, play]]);
      // Instants choisis loin d'un passage du sinus par zéro, où une marche ne se verrait pas.
      const outputs = await lab.render([1000], 1.6, [
        [0, play],
        [0.8027, (engine, id) => engine.setMix(id, { pan: -0.8, mid: 6 })],
        [1.2027, (engine, id) => engine.setMix(id, {})],
      ]);
      // L'écart avec la lecture non réglée doit naître de zéro, sans marche. Le
      // sinus de 1 kHz varie lui-même : 0,0131 par échantillon et par 0,1 d'amplitude.
      let jump = 0;
      for (const samples of outputs) {
        for (let i = 0.7 * 48000; i < samples.length; i++) {
          const diff = samples[i] - reference[i];
          jump = Math.max(jump, Math.abs(diff - (samples[i - 1] - reference[i - 1])));
        }
      }
      return { jump, change: lab.peak(outputs[0], 1, 1.15) };
    });
    t.diagnostic(JSON.stringify(result));
    assert.ok(result.change > 0.2, 'le réglage doit agir');
    assert.ok(result.jump < 0.03, `saut de ${result.jump}`);
  });

  // Une rampe interrompue repart de sa valeur courante, pas de son point de départ.
  // Crêtes par tranche de 2 ms (deux périodes à 1 kHz), de l'action à la fin.
  const envelope = (steps, from) => page.evaluate(async (steps, from) => {
    const [left] = await lab.render([1000], 1.9, steps.map(([at, method, ...args]) => [at, (engine, id) =>
      engine[method](...args.map(arg => (arg === '$id' ? id : arg)))]));
    const peaks = [];
    for (let at = from; at < 1.8; at += 0.002) peaks.push(lab.peak(left, at, at + 0.002));
    return peaks;
  }, steps, from);
  const PLAY = [0, 'play', '$id'];

  /** L'enveloppe monte de `start` à `end` sans jamais redescendre ni sauter. */
  function assertRise(peaks, start, end) {
    near(peaks[0], start, 0.012, 'départ');
    near(peaks.at(-1), end, 0.001, 'arrivée');
    peaks.reduce((previous, value, i) => {
      assert.ok(value > previous - 0.0005, `creux à ${i * 2} ms : ${previous} puis ${value}`);
      assert.ok(value < previous + 0.012, `saut à ${i * 2} ms : ${previous} puis ${value}`);
      return value;
    });
  }

  test('changer le volume atteint une lecture en cours', async () => {
    const peaks = await envelope([PLAY, [0.8, 'setVolume', '$id', 0.4]], 0.7);
    near(peaks[0], 0.1, 0.001, 'avant');
    near(peaks.at(-1), 0.04, 0.001, 'après');
  });

  test('changer le volume pendant le fondu de départ ne le fait pas retomber', async () => {
    assertRise(await envelope([PLAY, [0.152, 'setVolume', '$id', 0.9]], 0.152), 0.06, 0.09);
  });

  test('rétablir le volume général en plein fondu du minuteur remonte en douceur', async () => {
    assertRise(await envelope([PLAY, [0.4, 'fadeMaster', 0, 1], [1.24, 'setMasterVolume', 1]], 1.24), 0.016, 0.1);
  });

  test('glisser un curseur (appels rapprochés) suit sans creux ni saut', async () => {
    const drag = (method, args) => Array.from({ length: 60 }, (_, i) => [0.4 + i * 0.008, method, ...args((i + 1) / 60)]);
    assertRise(await envelope([[0, 'setVolume', '$id', 0.1], PLAY,
      ...drag('setVolume', x => ['$id', 0.1 + 0.9 * x])], 0.39), 0.01, 0.1);
    // À 1 kHz le médium agit en plein : +6 dB doublent le niveau.
    assertRise(await envelope([PLAY, ...drag('setMix', x => ['$id', { mid: 6 * x }])], 0.39), 0.1, 0.1995);
  });

  test("rejouer pendant le fondu : l'ancienne queue s'éteint avec ses propres réglages", async t => {
    const { tail, fresh, start } = await page.evaluate(async () => {
      const [left, right] = await lab.render([1000], 1.6, [
        [0, (engine, id) => engine.setMix(id, { pan: -1 })],
        [0, (engine, id) => engine.play(id)],
        [0.6, async (engine, id) => {
          engine.stop(id);
          engine.setMix(id, { pan: 1 });
          engine.setVolume(id, 0.8);
          await engine.play(id);
        }],
      ]);
      const peaks = samples => Array.from({ length: 10 }, (_, i) => lab.peak(samples, 0.6 + i * 0.04, 0.64 + i * 0.04));
      return { tail: peaks(left), fresh: peaks(right), start: lab.peak(left, 0.5, 0.6) };
    });
    t.diagnostic(`queue ${tail.map(v => v.toFixed(3))} ; nouveau ${fresh.map(v => v.toFixed(3))}`);
    near(start, 0.1 * Math.SQRT2, 0.002, 'avant arrêt');
    tail.reduce((previous, value) => {
      assert.ok(value <= previous + 1e-4, `la queue remonte : ${tail}`);
      return value;
    }, start);
    assert.ok(tail.at(-1) < 1e-4, `queue encore audible : ${tail.at(-1)}`);
    assert.ok(fresh[0] < 0.03, 'la nouvelle lecture doit partir de zéro');
    near(fresh.at(-1), 0.08 * Math.SQRT2, 0.002, 'nouvelle lecture');
  });

  test("régler pendant le fondu d'arrêt ne touche pas la queue", async () => {
    assert.equal(await page.evaluate(async () => {
      const [, right] = await lab.render([1000], 1, [
        [0, (engine, id) => engine.setMix(id, { pan: -1 })],
        [0, (engine, id) => engine.play(id)],
        [0.5, (engine, id) => { engine.stop(id); engine.setMix(id, { pan: 1 }); }],
      ]);
      return lab.peak(right, 0, 1) < 1e-4;
    }), true);
  });
});

describe('cycle de vie, sur le vrai contexte', () => {
  // Fondu d'arrêt de 0,25 s + 0,05 s, avec de la marge pour les gros tampons.
  const upstream = expected => page.waitFor(expected =>
    JSON.stringify(lab.upstream(engine.master)) === expected, JSON.stringify(expected));
  const NEUTRAL = ['AudioBufferSourceNode', 'GainNode'];
  const FULL = ['AudioBufferSourceNode', 'BiquadFilterNode', 'BiquadFilterNode', 'BiquadFilterNode',
    'GainNode', 'GainNode', 'StereoPannerNode'];

  beforeEach(() => page.evaluate(async () => {
    const { engine, id } = lab.engine([1000]);
    Object.assign(window, { engine, id });
    lab.ctx = await engine.ensureContext();
    lab.counts = {};
  }));
  // Un contexte oublié continuerait de tourner pendant les tests suivants.
  const closeContext = () => page.evaluate(() => engine.ctx.close());

  test('analyseurs sur le master : le côté opposé est muet', async () => {
    try {
      const run = () => page.evaluate(async () => {
        const splitter = engine.ctx.createChannelSplitter(2);
        engine.master.connect(splitter);
        const analysers = [0, 1].map(channel => {
          const analyser = engine.ctx.createAnalyser();
          splitter.connect(analyser, channel);
          return analyser;
        });
        const peaks = () => analysers.map(analyser => {
          const samples = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(samples);
          return Math.max(...samples.map(Math.abs));
        });
        // Sur un PC chargé, le son peut démarrer tard : on attend le niveau
        // plutôt qu'un délai fixe.
        const limit = performance.now() + 8000;
        let levels = peaks();
        while (levels[0] <= 0.1 && performance.now() < limit) {
          await new Promise(resolve => setTimeout(resolve, 50));
          levels = peaks();
        }
        return levels;
      });
      await page.evaluate(() => { engine.setMix(id, { pan: -1 }); return engine.play(id); });
      const [left, right] = await run();
      assert.ok(left > 0.1, `gauche ${left}`);
      assert.ok(right < 1e-4, `droite ${right}`);
    } finally { await closeContext(); }
  });

  test('les réglages survivent à stop/play, et la chaîne redevient minimale une fois neutre', async () => {
    try {
      await page.evaluate(() => { engine.setMix(id, { pan: 0.5, low: 3 }); return engine.play(id); });
      await upstream(FULL);
      await page.evaluate(() => engine.stop(id));
      await upstream([]);
      await page.evaluate(() => engine.play(id));
      await upstream(FULL);
      assert.deepEqual(await page.evaluate(() => engine.entries.get(id).mix), { pan: 0.5, low: 3, mid: 0, high: 0 });

      // Remis au neutre en lecture, les nœuds restent ; pas après relecture.
      await page.evaluate(() => engine.setMix(id));
      await upstream(FULL);
      await page.evaluate(() => { engine.stop(id); return engine.play(id); });
      await upstream(NEUTRAL);
    } finally { await closeContext(); }
  });

  test("les lectures arrêtées sont oubliées à la fin de leur fondu", async () => {
    try {
      const tails = await page.evaluate(async () => {
        for (let i = 0; i < 3; i++) { await engine.play(id); engine.stop(id); }
        return engine.entries.get(id).tails.size;
      });
      assert.equal(tails, 3);
      await page.waitFor(() => engine.entries.get(id).tails.size === 0);
    } finally { await closeContext(); }
  });

  test('stop/play rapides : une seule chaîne reste reliée', async () => {
    try {
      await page.evaluate(async () => {
        engine.setMix(id, { pan: 0.5, high: -6 });
        await engine.play(id);
        for (let i = 0; i < 10; i++) {
          engine.stop(id);
          const again = engine.play(id);
          if (i % 3 === 0) { engine.stop(id); engine.play(id); }
          await again;
          if (i % 2) await new Promise(resolve => setTimeout(resolve, 15));
        }
      });
      await upstream(FULL);
      assert.equal(await page.evaluate(() => engine.isPlaying(id)), true);
      await page.evaluate(() => engine.stop(id));
      await upstream([]);
      assert.equal(await page.evaluate(() => engine.isPlaying(id)), false);
    } finally { await closeContext(); }
  });

  test('unregister libère toute la chaîne, y compris une queue encore en fondu', async () => {
    try {
      const left = await page.evaluate(async () => {
        engine.setMix(id, { pan: 0.5, mid: 3 });
        await engine.play(id);
        engine.stop(id);
        await engine.play(id);
        engine.unregister(id);
        return lab.upstream(engine.master);
      });
      assert.deepEqual(left, []);
    } finally { await closeContext(); }
  });

  test('retiré pendant son chargement, un son ne démarre pas', async () => {
    try {
      assert.deepEqual(await page.evaluate(async () => {
        const playing = engine.play(id);
        engine.unregister(id);
        await playing;
        return [lab.upstream(engine.master), lab.counts.BufferSource ?? 0];
      }), [[], 0]);
    } finally { await closeContext(); }
  });
});
