// Mise à niveau des sons importés et table de bruitages.

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { launch, sleep } from './harness.mjs';

let page;
before(async () => { page = await launch(); });
after(() => page?.close());
beforeEach(() => page.load());

describe('mise à niveau d’un son importé', () => {
  /** Bruit de 40 s dont l'amplitude suit `steps` ([jusqu'à, niveau], …) ; niveaux en dB par seconde. */
  const level = steps => page.evaluate(steps => {
    const R = 8000, N = 40 * R;
    const engine = new AudioEngine();
    const buffer = new OfflineAudioContext(1, R, R).createBuffer(1, N, R);
    const data = buffer.getChannelData(0);
    for (let i = 0, seed = 1; i < N; i++) {
      seed = seed * 16807 % 2147483647;
      data[i] = steps.find(([until]) => i / R < until)[1] * (seed / 1073741823.5 - 1);
    }
    const measure = () => Array.from({ length: 40 }, (_, s) => {
      let sum = 0;
      for (let i = s * R; i < (s + 1) * R; i++) sum += data[i] ** 2;
      return 10 * Math.log10(sum / R + 1e-20);
    });
    const before = measure();
    engine._level(buffer);
    return { before, after: measure(), finite: data.every(Number.isFinite) };
  }, steps);

  test('une chanson forte arrive au niveau des sons fournis', async () => {
    const { before, after } = await level([[41, 0.9]]);
    assert.ok(before[20] > -7);
    after.forEach(db => assert.ok(Math.abs(db + 30) < 0.5, `${db} dB`));
  });

  test('les écarts entre passages forts et doux se resserrent', async t => {
    const { before, after } = await level([[20, 0.8], [41, 0.08]]);   // 20 dB d'écart
    const gap = levels => levels[10] - levels[30];
    t.diagnostic(`écart ${gap(before).toFixed(1)} → ${gap(after).toFixed(1)} dB`);
    assert.ok(gap(before) > 19);
    assert.ok(gap(after) > 0 && gap(after) < 9, 'le relief est réduit, pas inversé');
  });

  test('un silence reste un silence ; un fichier muet ne casse rien', async () => {
    const { after } = await level([[20, 0.5], [41, 0.0001]]);
    assert.ok(after[30] < after[10] - 40);
    const mute = await level([[41, 0]]);
    assert.ok(mute.finite);
  });
});

describe('graves d’un son importé', () => {
  /** Mélange de sinus [fréquence, amplitude] ; écart en dB, par fréquence, dû à `_softenBass`. */
  const soften = (tones, viaImport = false) => page.evaluate(async (tones, viaImport) => {
    const engine = new AudioEngine();
    await engine.ensureContext();
    const R = engine.ctx.sampleRate, N = 6 * R;
    const source = new OfflineAudioContext(1, 1, R).createBuffer(1, N, R);
    const input = source.getChannelData(0);
    for (let i = 0; i < N; i++) for (const [f, a] of tones) input[i] += a * Math.sin(2 * Math.PI * f * i / R);
    const level = (data, f) => {
      let re = 0, im = 0;
      for (let i = 2 * R; i < 4 * R; i++) {
        re += data[i] * Math.cos(2 * Math.PI * f * i / R);
        im += data[i] * Math.sin(2 * Math.PI * f * i / R);
      }
      return 10 * Math.log10(re * re + im * im + 1e-20);
    };
    const before = tones.map(([f]) => level(input, f));
    const output = (viaImport ? (await engine._process(source, 600, true)).buffer : engine._softenBass(source)).getChannelData(0);
    await engine.ctx.close();
    return tones.map(([f], i) => level(output, f) - before[i]);
  }, tones, viaImport);

  test('des graves envahissants baissent, le reste ne bouge pas', async t => {
    const [bass, voice, treble] = await soften([[80, 0.3], [1500, 0.1], [5000, 0.05]]);
    t.diagnostic(`80 Hz ${bass.toFixed(1)} dB, 1,5 kHz ${voice.toFixed(1)}, 5 kHz ${treble.toFixed(1)}`);
    assert.ok(bass < -9 && bass > -12.5);
    assert.ok(Math.abs(voice) < 0.5 && Math.abs(treble) < 0.5);
  });

  test('un son déjà léger en graves reste intact', async () => {
    (await soften([[80, 0.02], [1500, 0.1]])).forEach(db => assert.ok(Math.abs(db) < 0.01));
    (await soften([[80, 0]])).forEach(db => assert.ok(Number.isFinite(db)));
  });

  test('appliqué à l’import, sans remonter le reste', async () => {
    const [bass, voice] = await soften([[80, 0.3], [1500, 0.1]], true);
    assert.ok(bass - voice < -9, `${(bass - voice).toFixed(1)} dB`);
  });
});

describe('table de bruitages', () => {
  const open = async () => {
    await page.evaluate(() => document.getElementById('boardBtn').click());
    await page.settle();
    await page.evaluate(() => Promise.all(app._board.audio.buffers.values()));
  };
  const center = (selector, index = 0) => page.evaluate((selector, index) => {
    const r = document.querySelectorAll(selector)[index].getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  }, selector, index);
  const voices = () => page.evaluate(() => [...app._board.audio.voices.keys()]);
  /** Importe des fichiers WAV de `seconds` secondes, comme le fait le sélecteur. */
  const addFiles = (...files) => page.evaluate(async files => {
    await app._addPads(files.map(([name, seconds]) => {
      const n = seconds * 8000, view = new DataView(new ArrayBuffer(44 + n * 2));
      const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
      text(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); text(8, 'WAVEfmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, 8000, true); view.setUint32(28, 16000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
      text(36, 'data'); view.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) view.setInt16(44 + i * 2, 3000 * Math.sin(i / 4), true);
      return new File([view.buffer], name, { type: 'audio/wav' });
    }));
    await Promise.all(app._board.audio.buffers.values());
  }, files);

  test('chaque effet fourni s’entend, sans dépasser le maximum', async t => {
    await open();
    const effects = await page.evaluate(async () => Promise.all([...app._board.audio.buffers].map(async ([id, b]) => {
      const data = (await b).getChannelData(0);
      let peak = 0, sum = 0;
      for (const v of data) { peak = Math.max(peak, Math.abs(v)); sum += v * v; }
      return { id, seconds: data.length / (await b).sampleRate, peak, rms: Math.sqrt(sum / data.length) };
    })));
    assert.equal(effects.length, 8);
    for (const { id, seconds, peak, rms } of effects) {
      t.diagnostic(`${id} : ${seconds.toFixed(2)} s, crête ${peak.toFixed(2)}, RMS ${rms.toFixed(3)}`);
      assert.ok(peak <= 0.901 && peak > 0.15, `${id} : crête ${peak}`);
      assert.ok(rms > 0.03, `${id} : RMS ${rms}`);
    }
  });

  test('un appui joue l’effet, l’ambiance n’est pas touchée', async () => {
    await open();
    await page.tap(...await center('.board-pad', 2));
    assert.deepEqual(await voices(), ['applause']);
    assert.ok(await page.evaluate(() => document.querySelectorAll('.board-pad')[2].classList.contains('playing')));
    assert.deepEqual(await page.evaluate(() => [app.isPlaying, app.engine.ctx]), [false, null]);
    await page.tap(...await center('.board-foot .tonal-button'));
    assert.deepEqual(await voices(), []);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.board-pad.playing').length), 0);
  });

  test('un effet court se relance, un long s’arrête au second appui ; la fin éteint la touche', async () => {
    await open();
    await addFiles(['long_jingle.wav', 7]);
    const same = await page.evaluate(async () => {
      const { audio } = app._board;
      await audio.press('applause'); const first = audio.voices.get('applause');
      await audio.press('applause'); return first === audio.voices.get('applause');
    });
    assert.equal(same, false);
    const long = await page.evaluate(() => [...app.pads.keys()][0]);
    await page.evaluate(id => app._board.audio.press(id), long);
    assert.ok((await voices()).includes(long));
    await page.evaluate(id => app._board.audio.press(id), long);
    assert.ok(!(await voices()).includes(long));
    await page.evaluate(() => app._board.audio.press('pop'));
    await page.waitFor(() => !app._board.audio.voices.has('pop'));
  });

  test('défiler sur les touches ne lance rien', async () => {
    await open();
    await addFiles(...Array.from({ length: 12 }, (_, i) => [`son${i}.wav`, 1]));
    const [x, y] = await center('.board-pad', 7);
    await page.swipe(x, y, 0, -200);
    assert.deepEqual(await voices(), []);
    assert.ok(await page.evaluate(() => document.querySelector('.screen-body').scrollTop > 50));
    // « Tout arrêter » reste visible.
    const [, bottom] = await center('.board-foot .tonal-button');
    assert.ok(bottom < 780, `à ${bottom}`);
  });

  test('un bruitage importé survit au redémarrage, sans devenir un son d’ambiance', async () => {
    await open();
    await addFiles(['mon_rire.wav', 1]);
    await page.load({ keepStorage: true });
    await open();
    assert.deepEqual(await page.evaluate(() => [
      [...app.pads.values()].map(p => p.name), app.custom.size, document.querySelectorAll('#customRows .sound-row').length,
    ]), [['Mon Rire'], 0, 0]);
    await page.tap(...await center('.board-pad.own'));
    assert.equal((await voices()).length, 1);
  });

  /** Ouvre les réglages de la touche `index` par de vrais appuis. */
  const openPad = async index => {
    await page.tap(...await center('.board-head .text-button'));
    await page.tap(...await center('.board-pad', index));
  };

  test('supprimer un bruitage importé, avec ses réglages, sans le jouer', async () => {
    await open();
    await addFiles(['rire.wav', 1]);
    await openPad(8);
    assert.deepEqual(await voices(), []);
    await page.evaluate(() => { const [id] = app.pads.keys(); app._board.audio.tune(id, { volume: 0.5 }); });
    await page.tap(...await center('.pad-actions .icon-button'));
    assert.equal(await page.evaluate(() => document.querySelectorAll('.popup-menu button').length), 3);
    await page.evaluate(() => document.querySelectorAll('.popup-menu button')[2].click());
    await page.settle();
    await page.evaluate(() => document.querySelector('.dialog .danger').click());
    await page.settle();
    assert.deepEqual(await page.evaluate(async () => [
      app.pads.size, (await app._db.getAll()).length, localStorage.blanket_board, app._stack.length,
    ]), [0, 0, '{}', 1], 'il reste la table');
  });

  test('régler un effet fourni : gardé au redémarrage, rejoué au relâchement', async () => {
    await open();
    await openPad(1);
    assert.equal(await page.evaluate(() => document.querySelector('.pad-actions .icon-button')), null, 'un effet fourni ne se supprime pas');
    await page.evaluate(() => {
      const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); };
      set(document.querySelector('.pad-settings .board-volume input'), 50);
      set(document.querySelector('.pad-settings [data-key=pan]'), -40);
      document.querySelectorAll('.pad-settings .segmented button')[1].click();
      set(document.querySelectorAll('.pad-settings .eq-input')[4], 6);
    });
    await page.waitFor(() => app._board.audio.voices.has('buzzer'));
    assert.equal(await page.evaluate(() => document.querySelectorAll('.pad-settings .eq-band').length), 5);
    await page.load({ keepStorage: true });
    await open();
    assert.deepEqual(await page.evaluate(() => app._board.audio.settings('buzzer')), {
      volume: 0.25, mix: { pan: -0.4, low: 0, mid: 0, high: 0, bands: [0, 0, 0, 0, 6], graphic: true },
    });
    assert.deepEqual(await page.evaluate(() => [app._board.audio.settings('ding').volume, app.states.rain.mix.pan]), [1, 0]);
  });

  test('réinitialiser, puis fermer la feuille arrête l’écoute', async () => {
    await open();
    await page.evaluate(() => app._board.audio.tune('applause', { volume: 0.5, mix: { low: -6, pan: 0.5 } }));
    await openPad(2);
    await page.evaluate(() => document.querySelector('.mixer-reset').click());
    await page.waitFor(() => app._board.audio.voices.has('applause'));
    assert.deepEqual(await page.evaluate(() => app._board.audio.settings('applause')),
      { volume: 0.5, mix: { pan: 0, low: 0, mid: 0, high: 0 } }, 'le volume reste');
    await page.evaluate(() => app._closeTop());
    await page.settle();
    assert.deepEqual(await voices(), []);
  });

  test('le volume et l’EQ d’un effet s’entendent, sans saturer', async () => {
    await open();
    const levels = await page.evaluate(async () => {
      const { audio } = app._board;
      audio.setVolume(1);
      const listen = async settings => {
        audio.tune('buzzer', settings);
        await audio.play('buzzer');
        const probe = audio.ctx.createAnalyser();
        probe.fftSize = 8192;
        audio.voices.get('buzzer').gain.connect(probe);
        await new Promise(r => setTimeout(r, 450));
        const data = new Float32Array(8192);
        probe.getFloatTimeDomainData(data);
        return [Math.sqrt(data.reduce((a, v) => a + v * v, 0) / 8192), Math.max(...data.map(Math.abs))];
      };
      return [await listen({}), await listen({ volume: 0.25 }), await listen({ mix: { low: -12 } }),
        await listen({ mix: { bands: [12, 12, 12, 12, 12], graphic: true } })];
    });
    const [plain, quiet, thin, boosted] = levels;
    assert.ok(Math.abs(quiet[0] / plain[0] - 0.25) < 0.05, `volume : ${quiet[0] / plain[0]}`);
    assert.ok(thin[0] < plain[0] * 0.8, 'grave retiré');
    assert.ok(boosted[1] <= 1, `crête ${boosted[1]}`);
  });

  test('mettre un son de « Mes sons » sur une touche', async () => {
    await open();
    await addFiles(['pluie_perso.wav', 1]);
    await page.evaluate(() => {
      const { blob } = [...app.pads.values()][0];
      app._mountCustomSound({ id: 'custom_1', name: 'Mon piano', blob, icon: 'piano' });
    });
    await page.tap(...await center('.board-pad.add'));
    await page.evaluate(() => document.querySelectorAll('.popup-menu button')[1].click());
    await page.settle();
    await page.tap(...await center('.dialog .radio-row'));
    await page.waitFor(() => app.pads.size === 2);
    const [name, iconName, played] = await page.evaluate(async () => {
      const { id, name, icon } = [...app.pads.values()][1];
      await app._board.audio.press(id);
      return [name, icon, app._board.audio.voices.has(id)];
    });
    assert.deepEqual([name, iconName, played], ['Mon piano', 'piano', true]);
  });

  test('le début presque silencieux d’un son importé est sauté', async () => {
    /** Son de 440 Hz ; `steps` : ([jusqu'à, amplitude], …). Rend la durée gardée et le niveau du début. */
    const load = steps => page.evaluate(async steps => {
      const R = 8000, n = steps.at(-1)[0] * R, view = new DataView(new ArrayBuffer(44 + n * 2));
      const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
      text(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); text(8, 'WAVEfmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, R, true); view.setUint32(28, R * 2, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) {
        const amplitude = steps.find(([until]) => i / R < until)[1];
        view.setInt16(44 + i * 2, 32767 * amplitude * Math.sin(i * 2 * Math.PI * 440 / R), true);
      }
      const board = new SoundBoard();
      const buffer = await board._load('x', new Blob([view.buffer]));
      board.close();
      const data = buffer.getChannelData(0).subarray(0, buffer.sampleRate / 5);
      return { seconds: buffer.duration, first: Math.abs(data[0]), start: data.reduce((m, v) => Math.max(m, Math.abs(v)), 0) };
    }, steps);

    const song = await load([[4, 0.005], [9, 0.03], [20, 0.5]]);
    assert.ok(Math.abs(song.seconds - 11) < 0.15, `${song.seconds} s gardées`);
    assert.ok(song.start > 0.1, 'le son s’entend dès l’appui');
    assert.ok(song.first < 0.01, 'sans clic à la coupe');
    // Une intro douce mais audible n'est pas un silence.
    assert.ok(Math.abs((await load([[3, 0.1], [6, 0.5]])).seconds - 6) < 0.05);
    // La minute gardée se compte après la coupe.
    assert.ok(Math.abs((await load([[9, 0.005], [75, 0.5]])).seconds - 60) < 0.05);
    assert.ok(Math.abs((await load([[2, 0]])).seconds - 2) < 0.05, 'un fichier muet ne casse rien');
  });

  test('un fichier illisible prévient ; quitter la table libère le contexte', async () => {
    await open();
    await page.evaluate(async () => {
      await app._addPads([new File(['rien'], 'casse.mp3')]);
      window.audio = app._board.audio;
      app._pressPad([...app.pads.keys()][0], 'Casse');
    });
    await page.waitFor(() => document.getElementById('snackbar').classList.contains('show'));
    await page.evaluate(() => { window.audio.press('applause'); app._closeTop(); });
    await sleep(300);
    assert.deepEqual(await page.evaluate(() => [app._board, window.audio.ctx.state, window.audio.voices.size]), [null, 'closed', 0]);
  });

  test('le volume des bruitages est gardé, l’ambiance garde le sien', async () => {
    await open();
    await page.evaluate(() => {
      const s = document.querySelector('.board-volume input');
      s.value = 40; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change'));
    });
    assert.deepEqual(await page.evaluate(() => [
      Math.round(app._board.audio.volume * 100), JSON.parse(localStorage.blanket_ui).boardVolume, app.engine.masterVolume,
    ]), [16, 40, 0.8]);
  });

  test('textes présents dans les 6 langues, icônes présentes dans la police', async () => {
    const { missing, badIcons } = await page.evaluate(async () => {
      const keys = Object.keys(I18N.en).filter(k => /^(board|fx\.|soundboard|help\.board)/.test(k));
      const missing = LANGUAGES.flatMap(({ id }) => keys.filter(k => !I18N[id][k]).map(k => `${id}.${k}`));
      await document.fonts.load('24px "Material Symbols Rounded"');
      const badIcons = [];
      const check = () => document.querySelectorAll('.icon').forEach(el => {
        if (el.getClientRects().length && el.scrollWidth > el.clientWidth + 2) badIcons.push(el.textContent);
        const span = document.createElement('span');
        span.className = 'icon'; span.style.cssText = 'position:absolute;width:auto;font-size:24px;overflow:visible'; span.textContent = el.textContent;
        document.body.append(span);
        if (span.scrollWidth > 26) badIcons.push(el.textContent);
        span.remove();
      });
      check(); app._openBoard(); check(); app._closeTop(); app._openHelp(); check(); app._closeTop(); app._openSettings(); check();
      return { missing, badIcons: [...new Set(badIcons)] };
    });
    assert.deepEqual(missing, []);
    assert.deepEqual(badIcons, []);
  });
});
