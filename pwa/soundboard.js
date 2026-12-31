'use strict';

/*
 * Table de bruitages : un appui, un effet, par-dessus l'ambiance.
 *
 * Elle a son propre AudioContext. Celui de l'ambiance demande de gros tampons
 * pour ménager la batterie, donc réagit tard ; ici c'est l'inverse, et le
 * contexte n'existe que tant que la table est ouverte.
 *
 * Les effets fournis sont calculés ici, sans fichier ni licence à gérer.
 */

const BOARD_MAX_SECONDS = 60;
// Au-delà, un second appui arrête l'effet ; en deçà, il le relance.
const BOARD_LONG_SECONDS = 5;
const BOARD_RMS  = 10 ** (-18 / 20);
const BOARD_PEAK = 0.9;
// Début d'un son importé plus faible que ça, sous son passage le plus fort : sauté.
const BOARD_QUIET_DB = -18;

const BOARD_EFFECTS = [
  { id: 'ding',     icon: 'notifications' },
  { id: 'buzzer',   icon: 'block' },
  { id: 'applause', icon: 'celebration' },
  { id: 'rimshot',  icon: 'album' },
  { id: 'trombone', icon: 'sentiment_dissatisfied' },
  { id: 'suspense', icon: 'theater_comedy' },
  { id: 'whoosh',   icon: 'air' },
  { id: 'pop',      icon: 'bubble_chart' },
];

const synthEffect = (() => {
  const TAU = 2 * Math.PI;

  /** Bruit blanc reproductible : l'effet est le même à chaque ouverture. */
  const noise = () => {
    let seed = 1;
    return () => (seed = seed * 16807 % 2147483647) / 1073741823.5 - 1;
  };
  /** Ajoute `sample(t)` à partir de `at`, avec 5 ms d'attaque et de chute. */
  const add = (out, rate, at, seconds, sample) => {
    const from = Math.round(at * rate);
    const n = Math.min(Math.round(seconds * rate), out.length - from);
    for (let i = 0; i < n; i++) {
      out[from + i] += sample(i / rate) * Math.min(1, i / (0.005 * rate), (n - i) / (0.005 * rate));
    }
  };
  /** Son cuivré : harmoniques décroissantes, vibrato qui s'installe. */
  const brass = (f, { vibrato = 0, slide = 0, partials = 9 } = {}) => {
    let phase = 0, last = 0;
    return t => {
      phase += (t - last) * f * (1 + slide * t) * (1 + vibrato * Math.min(1, t) * Math.sin(TAU * 5.5 * t));
      last = t;
      let v = 0;
      for (let k = 1; k <= partials; k++) v += Math.sin(TAU * k * phase) / k ** 1.2;
      return v;
    };
  };

  const effects = {
    ding: [1.6, (out, rate) => {
      [[0, 988], [0.13, 1319]].forEach(([at, f]) => add(out, rate, at, 1.4, t =>
        [[1, 1, 3.5], [2, 0.5, 5], [3, 0.25, 8], [4.2, 0.12, 14]]
          .reduce((v, [ratio, level, decay]) => v + level * Math.exp(-decay * t) * Math.sin(TAU * f * ratio * t), 0)));
    }],
    buzzer: [0.8, (out, rate) => {
      add(out, rate, 0, 0.75, t => Math.tanh(4 * Math.sin(TAU * 116 * t)) + Math.tanh(4 * Math.sin(TAU * 155 * t)));
    }],
    applause: [4, (out, rate) => {
      const rnd = noise();
      for (let i = 0; i < 1100; i++) {
        const at = (rnd() + 1) / 2 * 3.9;
        const level = Math.min(1, at / 0.3, (3.95 - at) / 1.6) * (0.4 + 0.6 * Math.abs(rnd()));
        const f = 1500 + 700 * rnd();
        add(out, rate, at, 0.03, t => level * (Math.sin(TAU * f * t) * Math.exp(-t / 0.005) + rnd() * Math.exp(-t / 0.004)));
      }
    }],
    rimshot: [1.7, (out, rate) => {
      const rnd = noise();
      const tom = (at, f) => add(out, rate, at, 0.3, t =>
        1.2 * Math.exp(-12 * t) * Math.sin(TAU * f * (t + 0.02 * (1 - Math.exp(-30 * t)))) + 0.4 * rnd() * Math.exp(-60 * t));
      tom(0, 190); tom(0.17, 130);
      let previous = 0;
      add(out, rate, 0.42, 1.25, t => {
        const n = rnd(), high = n - previous;      // dérivée : ne garde que l'aigu
        previous = n;
        return 0.7 * high * Math.exp(-4.5 * t) + 1.2 * Math.exp(-25 * t) * Math.sin(TAU * 95 * t);
      });
    }],
    trombone: [2.7, (out, rate) => {
      [[0, 294, 0.32], [0.36, 277, 0.32], [0.72, 262, 0.32], [1.08, 247, 1.6]].forEach(([at, f, seconds], i) => {
        const voice = brass(f, i === 3 ? { vibrato: 0.012, slide: -0.05 } : {});
        add(out, rate, at, seconds, t => voice(t) * Math.min(1, t / 0.04) * (i === 3 ? Math.exp(-1.3 * t) : 1));
      });
    }],
    suspense: [3.4, (out, rate) => {
      [[0, 0.28, [147, 175, 220]], [0.36, 0.28, [147, 175, 220]], [0.72, 2.6, [104, 147, 208, 247]]].forEach(([at, seconds, chord]) =>
        chord.forEach(f => {
          const voice = brass(f, { vibrato: 0.006, partials: 7 });
          add(out, rate, at, seconds, t => voice(t) * Math.exp(-(seconds > 1 ? 1.2 : 3) * t));
        }));
    }],
    whoosh: [0.8, (out, rate) => {
      const rnd = noise();
      let low = 0, band = 0;
      add(out, rate, 0, 0.8, t => {
        const x = t / 0.8;
        const f = 2 * Math.sin(Math.PI * (300 + 2600 * Math.sin(Math.PI * x) ** 2) / rate);
        low += f * band;
        band += f * (rnd() - low - 0.5 * band);
        return band * Math.sin(Math.PI * x) ** 2;
      });
    }],
    pop: [0.12, (out, rate) => {
      add(out, rate, 0, 0.12, t => Math.exp(-35 * t) * Math.sin(TAU * (380 * t + 2600 * t * t)));
    }],
  };

  return (id, rate) => {
    const [seconds, build] = effects[id];
    const out = new Float32Array(Math.ceil(seconds * rate));
    build(out, rate);
    return out;
  };
})();

/**
 * Où commencer un son importé, en échantillons : une chanson s'ouvre souvent sur
 * plusieurs secondes presque muettes, et l'appui semblerait sans effet.
 * Seule la première minute compte : une intro douce n'est pas jugée sur le refrain.
 */
function audibleStart(buffer) {
  const W = Math.max(1, Math.round(buffer.sampleRate * 0.05));
  const end = Math.min(buffer.length, Math.floor(BOARD_MAX_SECONDS * buffer.sampleRate));
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const powers = [];
  for (let i = 0; i + W <= end; i += W) {
    let sum = 0;
    for (const data of channels) for (let j = i; j < i + W; j++) sum += data[j] ** 2;
    powers.push(sum);
  }
  const top = powers.reduce((a, b) => Math.max(a, b), 0);
  const first = powers.findIndex(p => p >= top * 10 ** (BOARD_QUIET_DB / 10));
  // Une fenêtre de marge, pour garder l'attaque entière.
  return Math.max(0, first - 1) * W;
}

/** Même force pour tous les effets, sans jamais dépasser le maximum. */
function levelEffect(buffer) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const W = Math.max(1, Math.round(buffer.sampleRate * 0.05));
  const powers = [];
  let peak = 0;
  for (let i = 0; i < buffer.length; i += W) {
    let sum = 0;
    const end = Math.min(buffer.length, i + W);
    for (const data of channels) {
      for (let j = i; j < end; j++) { sum += data[j] ** 2; peak = Math.max(peak, Math.abs(data[j])); }
    }
    powers.push(sum / (end - i) / channels.length);
  }
  if (!peak) return buffer;
  // Les silences et la fin des résonances ne comptent pas dans la force perçue.
  const top = powers.reduce((a, b) => Math.max(a, b), 0);
  const heard = powers.filter(p => p > top / 100);
  const rms = Math.sqrt(heard.reduce((a, b) => a + b, 0) / heard.length);
  const gain = Math.min(BOARD_RMS / rms, BOARD_PEAK / peak);
  for (const data of channels) for (let i = 0; i < data.length; i++) data[i] *= gain;
  return buffer;
}

class SoundBoard {
  constructor({ volume = 0.5, onState } = {}) {
    this.volume  = volume;
    this.onState = onState;          // (id, joue) à chaque début et fin
    this.buffers = new Map();        // id → promesse d'AudioBuffer
    this.voices  = new Map();        // id → { node, gain, level }
    this.tuned   = new Map();        // id → { volume, mix }, seulement pour les effets réglés
    const Ctor = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctor({ latencyHint: 'interactive' });
    this.output = this.ctx.createGain();
    this.output.gain.value = volume;
    this.output.connect(this.ctx.destination);
  }

  /** Prépare l'effet tout de suite : le premier appui doit déjà être immédiat. */
  add(id, blob) {
    this.buffers.set(id, this._load(id, blob));
    this.buffers.get(id).catch(() => {});
  }

  remove(id) {
    this.stop(id);
    this.buffers.delete(id);
    this.tuned.delete(id);
  }

  settings(id) { return this.tuned.get(id) ?? { volume: 1, mix: normalizeMix() }; }

  /** Règle un effet ; s'entend à l'appui suivant. */
  tune(id, settings) {
    const volume = settings?.volume;
    this.tuned.set(id, {
      volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1,
      mix: normalizeMix(settings?.mix),
    });
  }

  async _load(id, blob) {
    if (!blob) {
      const data = synthEffect(id, this.ctx.sampleRate);
      const buffer = this.ctx.createBuffer(1, data.length, this.ctx.sampleRate);
      buffer.copyToChannel(data, 0);
      return levelEffect(buffer);
    }
    const decoded = await this.ctx.decodeAudioData(await blob.arrayBuffer());
    const start  = audibleStart(decoded);
    const length = Math.min(decoded.length - start, Math.floor(BOARD_MAX_SECONDS * decoded.sampleRate));
    if (length === decoded.length) return levelEffect(decoded);
    const cut = this.ctx.createBuffer(decoded.numberOfChannels, length, decoded.sampleRate);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const data = decoded.getChannelData(c).subarray(start, start + length);
      const fade = start ? Math.min(length, Math.round(0.01 * decoded.sampleRate)) : 0;   // pas de clic à la coupe
      for (let i = 0; i < fade; i++) data[i] *= i / fade;
      cut.copyToChannel(data, c);
    }
    return levelEffect(cut);
  }

  /** Appui sur un effet. Rejette si le fichier est illisible. */
  async press(id) {
    const playing = this.voices.get(id);
    if (playing && playing.node.buffer.duration > BOARD_LONG_SECONDS) { this.stop(id); return; }
    await this.play(id);
  }

  /** Joue l'effet depuis le début, avec ses réglages. */
  async play(id) {
    const buffer = await this.buffers.get(id);
    if (!buffer || this.closed) return;
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (this.closed || !this.buffers.has(id)) return;

    this.stop(id);
    const { volume, mix } = this.settings(id);
    const node = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    node.buffer = buffer;
    const chain = [node];
    for (const { filters, gains } of Object.values(EQUALIZERS)) {
      const values = gains(mix);
      if (!values.some(Boolean)) continue;
      filters.forEach(({ type, frequency, Q = 1 }, i) => {
        chain.push(new BiquadFilterNode(this.ctx, { type, frequency, Q, gain: values[i] }));
      });
    }
    let makeup = 1;
    if (mix.pan) {
      chain.push(new StereoPannerNode(this.ctx, { pan: mix.pan }));
      if (buffer.numberOfChannels === 1) makeup = PAN_MAKEUP;
    }
    chain.push(gain, this.output);
    chain.reduce((from, to) => from.connect(to));
    // Un EQ poussé ne doit pas faire saturer la sortie.
    const loudest = BOARD_PEAK * eqBoost(mix) * makeup * Math.max(this.volume, 0.001) * Math.max(volume, 0.001);
    const level = gain.gain.value = volume * makeup * Math.min(1, 1 / loudest);
    const voice = { node, gain, level };
    node.onended = () => {
      chain.slice(0, -1).forEach(n => n.disconnect());
      if (this.voices.get(id) !== voice) return;
      this.voices.delete(id);
      this.onState?.(id, false);
    };
    this.voices.set(id, voice);
    node.start();
    this.onState?.(id, true);
  }

  stop(id) {
    const voice = this.voices.get(id);
    if (!voice) return;
    this.voices.delete(id);
    const now = this.ctx.currentTime;
    voice.gain.gain.setValueAtTime(voice.level, now);
    voice.gain.gain.linearRampToValueAtTime(0, now + 0.02);
    voice.node.stop(now + 0.03);
    this.onState?.(id, false);
  }

  stopAll() { [...this.voices.keys()].forEach(id => this.stop(id)); }

  setVolume(volume) {
    this.volume = volume;
    this.output.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.02);
  }

  /** App masquée : sans effet en cours, le contexte ne doit rien consommer. */
  rest() { if (!this.voices.size) this.ctx.suspend().catch(() => {}); }

  close() {
    this.closed = true;
    this.stopAll();
    // Laisse le court fondu se terminer.
    setTimeout(() => this.ctx.close().catch(() => {}), 60);
  }
}
