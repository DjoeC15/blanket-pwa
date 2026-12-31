'use strict';

/**
 * Moteur audio Web Audio pour Blanket.
 *
 * Remplace les N éléments <audio> — un décodeur Vorbis par son, actif en
 * permanence — par un graphe unique :
 *
 *   AudioBufferSourceNode ─┐
 *   AudioBufferSourceNode ─┼─→ GainNode (par son) ─→ masterGain ─→ sortie
 *   AudioBufferSourceNode ─┘
 *
 * Un son réglé (setMix) reçoit en plus, et seulement s'il en a besoin, un EQ
 * avant son gain et un panoramique après :
 *
 *   source ─→ [EQ 3 ou 5 bandes] ─→ gain ─→ [panner ─→ makeup] ─→ master
 *
 * Entre le master et la sortie, `headroom` baisse l'ensemble d'un cran fixe quand
 * la somme des sons pourrait dépasser le maximum (voir _updateHeadroom).
 *
 * Chaque son est décodé UNE seule fois vers du PCM mono au sampleRate du
 * contexte, puis bouclé depuis la mémoire. Pendant la lecture il ne reste
 * qu'une lecture mémoire, une multiplication et une somme : plus aucun
 * décodage ni rééchantillonnage, et un seul flux remis à l'OS au lieu de N.
 */

// Longueur maximale d'une boucle gardée en mémoire. Au-delà le son est coupé.
// À 48 kHz mono float32, 45 s ≈ 8,6 Mo par son.
//
// C'est le défaut, taillé pour les bruits d'ambiance intégrés (plusieurs
// dépassent 2 min) : la coupe ne s'y entend pas. Un son importé, lui, doit
// être joué en entier — register() accepte une limite par son.
const MAX_LOOP_SECONDS = 45;

// Crossfade appliqué à la jointure de boucle. Long quand on coupe un son
// (il faut recréer un point de bouclage), court sinon — là il ne sert qu'à
// absorber l'atténuation que le rééchantillonneur peut laisser en fin de
// buffer, qui produirait un clic toutes les N secondes.
const TRIM_CROSSFADE_SECONDS = 1.5;
const SEAM_CROSSFADE_SECONDS = 0.08;

// Sons importés : une chanson finit souvent par un fondu ou un silence, qui
// ferait un trou à chaque tour (voir _prepareLoop). Niveaux en dB sous le niveau
// moyen du morceau : en dessous de SILENCE on retire tout ; entre SILENCE et
// FADED, c'est une fin de fondu, dont on ne retire que quelques secondes pour ne
// pas amputer un morceau qui finit doucement.
const SONG_CROSSFADE_SECONDS = 4;
const SILENCE_DB = -40;
const FADED_DB   = -20;
const MAX_FADE_CUT_SECONDS = 10;

// Mise à niveau d'un son importé, une fois pour toutes au décodage. Une chanson
// du commerce est environ 15 dB plus forte que les ambiances fournies (-26 à
// -36 dB) et varie de plus de 20 dB : forte, elle les couvre ; douce, elle les
// laisse revenir. On réduit donc ces écarts, lentement pour que ça ne s'entende
// pas, puis on la ramène au niveau des autres sons (voir _level).
const LEVEL_TARGET_DB = -30;
const LEVEL_RATIO = 0.7;               // part des écarts de niveau supprimée
const LEVEL_RANGE_DB = [-15, 12];      // baisse et hausse maximales
const LEVEL_WINDOW_SECONDS = 2;

// Les graves d'une chanson dépassent de loin ceux des ambiances : ils couvrent la
// pluie, et une petite enceinte peut baisser tout le son pour les encaisser. On les
// ramène à la part qu'ils ont dans la pluie, sans dépasser BASS_MAX_CUT_DB.
const BASS_FREQUENCY = 300;
const BASS_SHARE_DB = -9;              // graves par rapport au reste du son
const BASS_MAX_CUT_DB = -12;

// Fondu au démarrage / à l'arrêt d'un son, pour éviter les clics.
const FADE_SECONDS = 0.25;

// Constante de temps des changements de réglage en cours de lecture.
const RAMP_SECONDS = 0.03;

// Réglages par son : panoramique de -1 (gauche) à 1 (droite), EQ 3 bandes en dB.
// Un son passé à l'EQ 5 bandes porte en plus `bands` (dB) et `graphic: true` ;
// `bands` reste en mémoire quand on revient à 3 bandes. Un seul EQ agit à la fois.
const NEUTRAL_MIX = Object.freeze({ pan: 0, low: 0, mid: 0, high: 0 });
const MIX_LIMITS  = { pan: [-1, 1], low: [-12, 6], mid: [-12, 6], high: [-12, 6] };

const GRAPHIC_FREQUENCIES = [60, 250, 1000, 4000, 12000];
const GRAPHIC_LIMITS = [-12, 12];

const clampOrZero = (value, [min, max]) => (typeof value === 'number' && !Number.isNaN(value)
  ? Math.min(max, Math.max(min, value)) : 0);

/** Copie complète et bornée ; tout champ absent ou non numérique vaut 0. */
function normalizeMix(mix) {
  const result = Object.fromEntries(Object.entries(MIX_LIMITS)
    .map(([key, limits]) => [key, clampOrZero(mix?.[key], limits)]));
  if (Array.isArray(mix?.bands)) {
    result.bands = GRAPHIC_FREQUENCIES.map((_, i) => clampOrZero(mix.bands[i], GRAPHIC_LIMITS));
    if (mix.graphic === true) result.graphic = true;
  }
  return result;
}

const EQ_BANDS = {
  low:  { type: 'lowshelf',  frequency: 200 },
  mid:  { type: 'peaking',   frequency: 1000, Q: 0.7 },
  high: { type: 'highshelf', frequency: 4000 },
};

// Les deux EQ. Changer d'EQ en cours de lecture laisse les deux en série, celui
// qu'on quitte étant ramené à zéro sans claquement. `gains` : dB de chaque filtre pour ces
// réglages, tous nuls si l'autre EQ est choisi.
const EQUALIZERS = {
  simple: {
    filters: Object.values(EQ_BANDS),
    gains: mix => Object.keys(EQ_BANDS).map(band => (mix.graphic ? 0 : mix[band])),
  },
  graphic: {
    filters: GRAPHIC_FREQUENCIES.map(frequency => ({ type: 'peaking', frequency, Q: 0.9 })),
    gains: mix => GRAPHIC_FREQUENCIES.map((_, i) => (mix.graphic ? mix.bands[i] : 0)),
  },
};

/** Gain maximal que l'EQ peut ajouter ; deux bandes voisines se cumulent un peu. */
function eqBoost(mix) {
  const raised = [...EQUALIZERS.simple.gains(mix), ...EQUALIZERS.graphic.gains(mix)].filter(gain => gain > 0);
  if (!raised.length) return 1;
  return 10 ** ((Math.max(...raised) + (raised.length > 1 ? 2 : 0)) / 20);
}

// StereoPanner répartit une source mono à puissance constante : -3 dB de chaque
// côté au centre. Ce gain fixe les compense, pour que l'insérer ne s'entende pas.
const PAN_MAKEUP = Math.SQRT2;

// Version du format de cache PCM. À incrémenter si l'une des constantes
// ci-dessus, le down-mix ou le format de clé changent : les entrées d'une
// autre version sont purgées à l'ouverture du cache.
const PCM_CACHE_VERSION = 5;

/**
 * Sortie audio.
 *
 *   'direct' (défaut)  → master → ctx.destination
 *      Un seul flux remis à l'OS.
 *
 *   'element'          → master → MediaStreamAudioDestinationNode → <audio>
 *      Android y voit un vrai élément média, ce qui rend la notification
 *      MediaSession fiable *dans un navigateur*.
 *
 * Mesuré sur Galaxy S21 / Android 15 (dumpsys audio, 2 sons actifs) :
 * 'element' ouvre DEUX flux AAudio simultanés en état `started` — celui de
 * l'AudioContext et celui de l'<audio> — là où 'direct' n'en ouvre qu'un.
 * C'est exactement le surcoût que ce moteur cherche à éliminer.
 *
 * Et dans l'APK Capacitor, la contrepartie est nulle : une WebView ne
 * remonte pas MediaSession vers la notification système (c'est une
 * fonctionnalité de Chrome, pas de WebView). 'element' n'y coûte donc que le
 * flux supplémentaire. D'où le défaut 'direct'.
 *
 * Bascule dans la console : localStorage.blanket_sink = 'element'
 * puis recharger. Un échec de 'element' retombe automatiquement sur 'direct'.
 */
const SINK_MODE = (() => {
  try { return localStorage.getItem('blanket_sink') || 'direct'; }
  catch (_) { return 'element'; }
})();

// ─── Cache PCM (IndexedDB) ───────────────────────────────────────────────────
//
// Base distincte de `blanket_db` (sons personnalisés) pour ne pas toucher au
// schéma ni à la version de celle-ci. Le cache est best-effort : toute erreur
// est avalée, on retombe simplement sur un décodage complet.

class PcmCache {
  constructor() {
    this._db = null;
    this._ready = new Promise(resolve => {
      let req;
      try { req = indexedDB.open('blanket_pcm', 1); }
      catch (_) { return resolve(); }

      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('pcm')) {
          db.createObjectStore('pcm', { keyPath: 'key' });
        }
      };
      req.onsuccess = e => { this._db = e.target.result; resolve(); this._prune(); };
      req.onerror   = () => resolve();
      req.onblocked = () => resolve();
    });
  }

  /** Supprime les entrées écrites par une autre version du format. */
  _prune() {
    const suffix = `@v${PCM_CACHE_VERSION}`;
    this._run('readonly', s => s.getAllKeys())
      .then(keys => (keys || [])
        .filter(k => !String(k).endsWith(suffix))
        .forEach(k => this.remove(k)))
      .catch(() => {});
  }

  async _run(mode, fn) {
    await this._ready;
    if (!this._db) return null;
    return new Promise(resolve => {
      let req;
      try { req = fn(this._db.transaction('pcm', mode).objectStore('pcm')); }
      catch (_) { return resolve(null); }
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror   = () => resolve(null);
    });
  }

  get(key)    { return this._run('readonly',  s => s.get(key)); }
  put(record) { return this._run('readwrite', s => s.put(record)); }
  remove(key) { return this._run('readwrite', s => s.delete(key)); }
}

// ─── Journal des coupures ────────────────────────────────────────────────────
//
// Une coupure en pleine nuit ne laisse aucune trace. On note donc quand Android
// suspend le contexte, et quand l'horloge audio prend du retard sur l'horloge
// réelle : le son s'est alors arrêté. À lire dans localStorage.blanket_audio_log.

const LOG_KEY = 'blanket_audio_log';
const LOG_SIZE = 100;
const WATCH_MS = 30_000;
const STALL_SECONDS = 0.25;

function logAudio(event) {
  try {
    const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    log.push({ at: new Date().toISOString(), ...event });
    localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(-LOG_SIZE)));
  } catch (_) {}
}

// ─── Moteur ──────────────────────────────────────────────────────────────────

class AudioEngine {
  constructor() {
    this.ctx          = null;
    this.master       = null;
    this.headroom     = null;
    this.masterVolume = 0.8;
    this.entries      = new Map();
    this._cache       = new PcmCache();
    this._sinkEl      = null;
    this._streamDest  = null;
  }

  get sampleRate() { return this.ctx ? this.ctx.sampleRate : 48000; }

  /**
   * Crée / réveille le contexte. DOIT être appelé depuis un geste utilisateur
   * la première fois (politique d'autoplay).
   */
  async ensureContext() {
    if (!this.ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) throw new Error('Web Audio non disponible');

      // latencyHint 'playback' demande les plus gros buffers possibles :
      // moins de réveils du CPU par seconde, donc moins de batterie.
      this.ctx = new Ctor({ latencyHint: 'playback' });

      this.master = this.ctx.createGain();
      this.master.gain.value = this.masterVolume;
      this.headroom = this.ctx.createGain();
      this.master.connect(this.headroom);
      this._connectSink();
      this._watch();
    }

    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch (_) {}
    }
    if (this._sinkEl && this._sinkEl.paused) {
      try { await this._sinkEl.play(); }
      catch (_) { this._fallbackToDirectSink(); }
    }
    return this.ctx;
  }

  _connectSink() {
    const canStream = typeof this.ctx.createMediaStreamDestination === 'function';

    if (SINK_MODE === 'element' && canStream) {
      this._streamDest = this.ctx.createMediaStreamDestination();
      this.headroom.connect(this._streamDest);

      const el = document.createElement('audio');
      el.srcObject = this._streamDest.stream;
      el.preload   = 'auto';
      el.setAttribute('playsinline', '');
      el.style.display = 'none';
      document.body.appendChild(el);
      this._sinkEl = el;
    } else {
      this.headroom.connect(this.ctx.destination);
    }
  }

  /** Le sink <audio> a échoué : on repasse sur la sortie directe. */
  _fallbackToDirectSink() {
    if (!this._sinkEl) return;
    console.warn('[blanket] sink <audio> indisponible, bascule sur ctx.destination');
    try { this.headroom.disconnect(this._streamDest); } catch (_) {}
    try { this._sinkEl.srcObject = null; this._sinkEl.remove(); } catch (_) {}
    this._sinkEl = this._streamDest = null;
    this.headroom.connect(this.ctx.destination);
  }

  /** Alimente le journal des coupures. Un réveil toutes les 30 s, rien en pause. */
  _watch() {
    const { ctx } = this;
    let last = null;
    ctx.addEventListener('statechange', () => {
      last = null;
      logAudio({ state: ctx.state });
    });
    setInterval(() => {
      if (ctx.state !== 'running') { last = null; return; }
      const now = { audio: ctx.currentTime, real: performance.now() / 1000 };
      const late = last ? (now.real - last.real) - (now.audio - last.audio) : 0;
      if (late > STALL_SECONDS) logAudio({ stall: Math.round(late * 100) / 100 });
      last = now;
    }, WATCH_MS);
  }

  // ─── Enregistrement des sons ───────────────────────

  /**
   * @param {{url?: string, blob?: Blob}} source
   * @param {{maxSeconds?: number, song?: boolean, onTrim?: (duration: number) => void}} [options]
   *   song       — enchaîne la fin sur le début même si le fichier finit en fondu.
   *   maxSeconds — durée gardée en mémoire (défaut MAX_LOOP_SECONDS).
   *   onTrim     — appelé au décodage si le son a dû être coupé à maxSeconds.
   */
  register(id, source, { maxSeconds = MAX_LOOP_SECONDS, song = false, onTrim = null } = {}) {
    if (this.entries.has(id)) return;
    this.entries.set(id, {
      source,
      maxSeconds,
      song,
      onTrim,
      buffer:  null,
      loopStart: 0,         // reprise de boucle, en secondes (début au premier tour)
      peak:    1,           // amplitude maximale du buffer
      voice:   null,        // lecture en cours, voir _createVoice()
      tails:   new Set(),   // lectures arrêtées, encore en fondu
      volume:  0.5,
      mix:     NEUTRAL_MIX,
      wanted:  false,
      loading: null,
    });
  }

  unregister(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.stop(id);
    entry.tails.forEach(voice => this._releaseVoice(entry, voice));
    entry.buffer = null;
    this.entries.delete(id);
    this._cache.remove(this._cacheKey(id, entry)).catch(() => {});
  }

  // ─── Lecture ───────────────────────────────────────

  async play(id) {
    const entry = this.entries.get(id);
    if (!entry) return;

    entry.wanted = true;
    await this.ensureContext();

    const buffer = await this._buffer(id, entry);
    // L'utilisateur a pu désactiver le son pendant le chargement,
    // ou une lecture a déjà démarré entre-temps.
    if (!buffer || !entry.wanted || entry.voice) return;

    const voice = entry.voice = this._createVoice(buffer, entry.mix, entry.loopStart);
    const now   = this.ctx.currentTime;
    const g     = voice.gain.gain;
    g.setValueAtTime(0, now);
    g.linearRampToValueAtTime(entry.volume, now + FADE_SECONDS);
    voice.node.start();
    this._updateHeadroom();
  }

  stop(id) {
    const entry = this.entries.get(id);
    if (!entry) return;

    entry.wanted = false;
    const voice = entry.voice;
    if (!voice) return;
    entry.voice = null;
    entry.tails.add(voice);
    this._updateHeadroom();

    const g   = voice.gain.gain;
    const now = this._hold(g);
    g.linearRampToValueAtTime(0, now + FADE_SECONDS);

    voice.node.onended = () => this._releaseVoice(entry, voice);
    try { voice.node.stop(now + FADE_SECONDS + 0.05); } catch (_) {}
  }

  isPlaying(id) { return Boolean(this.entries.get(id)?.voice); }

  /** Met en pause le thread audio : consommation CPU nulle. */
  async suspend() {
    if (!this.ctx) return;
    if (this._sinkEl) this._sinkEl.pause();
    try { await this.ctx.suspend(); } catch (_) {}
  }

  async resume() {
    if (!this.ctx) return;
    try { await this.ctx.resume(); } catch (_) {}
    if (this._sinkEl && this._sinkEl.paused) {
      try { await this._sinkEl.play(); }
      catch (_) { this._fallbackToDirectSink(); }
    }
  }

  // ─── Volumes ───────────────────────────────────────

  setVolume(id, volume) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.volume = volume;
    if (!entry.voice) return;
    this._ramp(entry.voice.gain.gain, volume);
    this._updateHeadroom();
  }

  /**
   * Panoramique et EQ d'un son. Tout champ absent ou non numérique vaut 0 :
   * `setMix(id)` remet donc au neutre. Appelable à tout moment, même avant la
   * création du contexte.
   * @param {{pan?: number, low?: number, mid?: number, high?: number,
   *          graphic?: boolean, bands?: number[]}} [mix]
   */
  setMix(id, mix) {
    const entry = this.entries.get(id);
    if (!entry) return;

    entry.mix = normalizeMix(mix);
    const voice = entry.voice;
    if (!voice) return;
    // Les nœuds manquants sont insérés neutres, donc sans effet audible, puis
    // rampés. Ceux devenus inutiles restent : les retirer pourrait claquer. Le
    // prochain play() reconstruit la chaîne minimale.
    this._insertMixNodes(voice, entry.mix);
    for (const [name, filters] of Object.entries(voice.eq)) {
      const gains = EQUALIZERS[name].gains(entry.mix);
      filters.forEach((filter, i) => this._ramp(filter.gain, gains[i]));
    }
    if (voice.panner) this._ramp(voice.panner.pan, entry.mix.pan);
    this._updateHeadroom();
  }

  setMasterVolume(volume) {
    this.masterVolume = volume;
    if (!this.master) return;
    this._ramp(this.master.gain, volume);
    this._updateHeadroom();
  }

  /**
   * Empêche la somme des sons de dépasser le maximum de la sortie.
   *
   * Au-delà, les crêtes d'une musique forte sont écrêtées et avalent les sons
   * discrets pendant ces passages : ils semblent baisser puis revenir. Un
   * compresseur ferait pareil, en plus de coûter du CPU. On prend donc le pire
   * cas (crêtes additionnées) et on baisse tout d'un cran qui ne dépend que des
   * réglages, jamais de ce qui joue : l'équilibre entre les sons ne bouge pas.
   * Tant que la somme tient, ce qui est le cas courant, le gain vaut 1.
   */
  _updateHeadroom() {
    if (!this.headroom) return;
    let left = 0, right = 0;
    for (const { voice, volume, mix, peak } of this.entries.values()) {
      if (!voice) continue;
      const level = volume * peak * eqBoost(mix);
      const angle = (mix.pan + 1) * Math.PI / 4;
      left  += level * PAN_MAKEUP * Math.cos(angle);
      right += level * PAN_MAKEUP * Math.sin(angle);
    }
    const target = Math.min(1, 1 / (this.masterVolume * Math.max(left, right)));
    if (target === this._headroomTarget) return;
    // Descendre vite, avant que le nouveau son n'ait fini son fondu ; remonter
    // doucement, pour que l'arrêt d'un son ne fasse pas bondir les autres.
    const seconds = target < (this._headroomTarget ?? 1) ? RAMP_SECONDS : 0.5;
    this._headroomTarget = target;
    this.headroom.gain.setTargetAtTime(target, this._hold(this.headroom.gain), seconds);
  }

  /**
   * Rampe linéaire du volume général sur `seconds`, sans toucher à
   * `masterVolume` : le minuteur s'en sert pour le fondu final, puis
   * `setMasterVolume(masterVolume)` rétablit le réglage de l'utilisateur.
   */
  fadeMaster(volume, seconds) {
    if (!this.master) return;
    const now = this._hold(this.master.gain);
    this.master.gain.linearRampToValueAtTime(volume, now + seconds);
  }

  /**
   * Fige `param` à sa valeur courante et renvoie l'instant présent. Annuler une
   * rampe linéaire inachevée ne suffit pas : la valeur reviendrait d'un coup à
   * son point de départ (minuteur prolongé en plein fondu : 16 % → 100 %).
   */
  _hold(param) {
    const now = this.ctx.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    return now;
  }

  _ramp(param, value) {
    param.setTargetAtTime(value, this._hold(param), RAMP_SECONDS);
  }

  // ─── Chaîne d'une lecture ──────────────────────────
  //
  // Chaque lecture a ses propres nœuds, gain compris : un son relancé pendant
  // son fondu d'arrêt ne remonte pas l'ancienne lecture et ne change pas ses
  // réglages. Tous sont déconnectés à la fin du fondu.

  /** Chaîne minimale pour ces réglages, muette et non démarrée. */
  _createVoice(buffer, mix, loopStart = 0) {
    const node = this.ctx.createBufferSource();
    node.buffer = buffer;
    node.loop   = true;
    if (loopStart) {
      node.loopStart = loopStart;
      node.loopEnd   = buffer.duration;
    }

    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    node.connect(gain);
    gain.connect(this.master);

    const voice = { node, gain, eq: {}, panner: null, makeup: null };
    this._insertMixNodes(voice, mix);
    // Rien ne joue encore : les réglages s'appliquent d'emblée, sans rampe.
    for (const [name, filters] of Object.entries(voice.eq)) {
      const gains = EQUALIZERS[name].gains(mix);
      filters.forEach((filter, i) => { filter.gain.value = gains[i]; });
    }
    if (voice.panner) voice.panner.pan.value = mix.pan;
    return voice;
  }

  /** Ajoute, neutres, les nœuds que ces réglages exigent et qui manquent. */
  _insertMixNodes(voice, mix) {
    for (const [name, { filters, gains }] of Object.entries(EQUALIZERS)) {
      if (voice.eq[name] || !gains(mix).some(Boolean)) continue;
      const added = filters.map(({ type, frequency, Q }) => {
        const filter = this.ctx.createBiquadFilter();
        filter.type = type;
        filter.frequency.value = frequency;
        if (Q) filter.Q.value = Q;
        return filter;
      });
      added.reduce((from, to) => from.connect(to));
      // En tête de chaîne : seule la sortie de la source est rebranchée.
      const next = Object.values(voice.eq).at(-1)?.[0] ?? voice.gain;
      added.at(-1).connect(next);
      voice.node.disconnect();
      voice.node.connect(added[0]);
      voice.eq[name] = added;
    }

    if (!voice.panner && mix.pan) {
      voice.panner = this.ctx.createStereoPanner();
      voice.makeup = this.ctx.createGain();
      voice.makeup.gain.value = PAN_MAKEUP;
      voice.panner.connect(voice.makeup);
      voice.makeup.connect(this.master);
      voice.gain.disconnect();
      voice.gain.connect(voice.panner);
    }
  }

  _releaseVoice(entry, voice) {
    entry.tails.delete(voice);
    const { node, gain, eq, panner, makeup } = voice;
    for (const n of [node, ...Object.values(eq).flat(), gain, panner, makeup]) n?.disconnect();
  }

  // ─── Chargement & traitement ───────────────────────

  _cacheKey(id, entry) {
    return `${id}@${this.sampleRate}@${entry.maxSeconds}s@v${PCM_CACHE_VERSION}`;
  }

  _buffer(id, entry) {
    if (entry.buffer) return Promise.resolve(entry.buffer);

    if (!entry.loading) {
      entry.loading = this._load(id, entry)
        .then(({ buffer, loopStart }) => {
          entry.buffer    = buffer;
          entry.loopStart = loopStart;
          entry.peak      = this._peak(buffer);
          return buffer;
        })
        .catch(err => {
          console.warn('[blanket] chargement audio échoué:', id, err);
          entry.loading = null;   // autorise une nouvelle tentative
          return null;
        });
    }
    return entry.loading;
  }

  async _load(id, entry) {
    const rate = this.ctx.sampleRate;
    const key  = this._cacheKey(id, entry);

    // 1. PCM déjà traité lors d'une session précédente ?
    const cached = await this._cache.get(key);
    if (cached?.pcm?.length) {
      const buf = this.ctx.createBuffer(1, cached.pcm.length, rate);
      buf.copyToChannel(cached.pcm, 0);
      return { buffer: buf, loopStart: cached.loopStart };
    }

    // 2. Octets compressés
    const bytes = entry.source.blob
      ? await entry.source.blob.arrayBuffer()
      : await fetch(entry.source.url).then(r => {
          if (!r.ok) throw new Error(`HTTP ${r.status} sur ${entry.source.url}`);
          return r.arrayBuffer();
        });

    // 3. Décodage — l'opération coûteuse, faite une seule fois
    const decoded = await this._decode(bytes);

    // 4. Mono, au sampleRate du contexte, coupé si trop long
    const trimmed   = decoded.duration > entry.maxSeconds;
    const processed = await this._process(decoded, entry.maxSeconds, entry.song);
    if (trimmed && entry.onTrim) {
      try { entry.onTrim(decoded.duration); } catch (_) {}
    }

    // 5. Mise en cache (best-effort, ne doit jamais bloquer la lecture)
    this._cache
      .put({ key, rate, loopStart: processed.loopStart, pcm: processed.buffer.getChannelData(0).slice() })
      .catch(() => {});

    return processed;
  }

  /** decodeAudioData en version promesse, avec repli sur l'ancienne signature. */
  _decode(bytes) {
    return new Promise((resolve, reject) => {
      const ret = this.ctx.decodeAudioData(bytes, resolve, reject);
      if (ret && typeof ret.then === 'function') ret.then(resolve, reject);
    });
  }

  /**
   * Down-mix mono + rééchantillonnage vers le sampleRate du contexte, via un
   * OfflineAudioContext à 1 canal (le mixage stéréo→mono est fait par Web
   * Audio). Les sons plus longs que maxSeconds sont coupés.
   */
  async _process(buffer, maxSeconds, song = false) {
    const rate     = this.ctx.sampleRate;
    const trimming = buffer.duration > maxSeconds;
    const crossfade = song ? 0 : trimming ? TRIM_CROSSFADE_SECONDS : SEAM_CROSSFADE_SECONDS;
    const seconds  = trimming ? maxSeconds + crossfade : buffer.duration;
    const frames   = Math.floor(Math.min(seconds, buffer.duration) * rate);

    const Ctor = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const off  = new Ctor(1, frames, rate);
    const src  = off.createBufferSource();
    src.buffer = buffer;
    src.connect(off.destination);
    src.start(0);

    const rendered = await off.startRendering();
    return song
      ? this._prepareLoop(this._softenBass(this._level(rendered)), trimming)
      : { buffer: this._foldLoop(rendered, crossfade), loopStart: 0 };
  }

  /**
   * Met un son importé au niveau des sons fournis (modifie le buffer). Fait
   * avant la boucle : ses deux bouts, mêlés ensuite, ont déjà le bon niveau.
   */
  _level(buffer) {
    const data = buffer.getChannelData(0);
    const W = Math.round(buffer.sampleRate * 0.05);
    const power = [];
    for (let i = 0; i < data.length; i += W) {
      const end = Math.min(data.length, i + W);
      let sum = 0;
      for (let j = i; j < end; j++) sum += data[j] * data[j];
      power.push(sum / (end - i));
    }
    const average = values => values.reduce((a, b) => a + b, 0) / values.length;
    const mean = average(power);
    if (!mean) return buffer;                                   // fichier muet

    /** Moyenne glissante centrée : le gain bouge avant et après, sans à-coup. */
    const smooth = (values, seconds) => {
      const reach = Math.round(seconds / 2 / 0.05);
      const sums = [0];
      values.forEach(v => sums.push(sums.at(-1) + v));
      return values.map((_, i) => {
        const from = Math.max(0, i - reach), to = Math.min(values.length, i + reach + 1);
        return (sums[to] - sums[from]) / (to - from);
      });
    };
    const [down, up] = LEVEL_RANGE_DB;
    const gains = smooth(smooth(power, LEVEL_WINDOW_SECONDS).map(p =>
      Math.min(up, Math.max(down, -LEVEL_RATIO * 10 * Math.log10(p / mean + 1e-12)))), LEVEL_WINDOW_SECONDS / 2)
      .map(db => 10 ** (db / 20));

    const audible = power.map((p, i) => p * gains[i] ** 2).filter((_, i) => power[i] > mean * 10 ** (SILENCE_DB / 10));
    const scale = 10 ** (LEVEL_TARGET_DB / 20) / Math.sqrt(average(audible));
    for (let i = 0; i < data.length; i++) {
      const at = Math.max(0, i / W - 0.5), k = Math.min(gains.length - 1, Math.floor(at));
      const next = gains[Math.min(gains.length - 1, k + 1)];
      data[i] *= scale * (gains[k] + (next - gains[k]) * (at - k));
    }
    return buffer;
  }

  /**
   * Baisse les graves d'un son importé, seulement s'ils sont envahissants
   * (modifie le buffer). Fait après _level, sinon il remonterait tout le reste.
   */
  _softenBass(buffer) {
    const data = buffer.getChannelData(0);
    const rate = buffer.sampleRate;

    // Part des graves, isolés par deux passe-bas simples à la suite.
    const k = 1 - Math.exp(-2 * Math.PI * BASS_FREQUENCY / rate);
    let one = 0, two = 0, low = 0, total = 0;
    for (const x of data) {
      one += k * (x - one);
      two += k * (one - two);
      low += two * two;
      total += x * x;
    }
    const share = 10 * Math.log10((low + 1e-12) / (Math.max(0, total - low) + 1e-12));
    const cut = Math.max(BASS_MAX_CUT_DB, BASS_SHARE_DB - share);
    if (cut >= 0) return buffer;

    // Filtre « low shelf » (Audio EQ Cookbook), le même que celui de Web Audio.
    // Calculé sur place : un second rendu doublerait la mémoire d'une chanson.
    const A = 10 ** (cut / 40), w = 2 * Math.PI * BASS_FREQUENCY / rate;
    const cos = Math.cos(w), slope = 2 * Math.sqrt(A) * Math.sin(w) / Math.SQRT2;
    const a0 = (A + 1) + (A - 1) * cos + slope;
    const b0 = A * ((A + 1) - (A - 1) * cos + slope) / a0;
    const b1 = 2 * A * ((A - 1) - (A + 1) * cos) / a0;
    const b2 = A * ((A + 1) - (A - 1) * cos - slope) / a0;
    const a1 = -2 * ((A - 1) + (A + 1) * cos) / a0;
    const a2 = ((A + 1) + (A - 1) * cos - slope) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < data.length; i++) {
      const x = data[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      data[i] = y;
    }
    return buffer;
  }

  _peak(buffer) {
    let peak = 0;
    for (const v of buffer.getChannelData(0)) {
      if (v > peak) peak = v; else if (-v > peak) peak = -v;
    }
    return peak;
  }

  /**
   * Boucle d'un son importé : retire le silence des deux bouts et la toute fin
   * d'un fondu, puis mêle les dernières secondes au début.
   *
   * Le mélange est écrit à la FIN du buffer et la boucle reprend juste après la
   * partie déjà mêlée (`loopStart`) : au premier tour, le morceau commence donc
   * normalement. Un fichier déjà plein jusqu'aux deux bouts (boucle préparée)
   * garde sa durée et ne reçoit que la jointure courte.
   */
  _prepareLoop(rendered, cut) {
    const rate = rendered.sampleRate;
    const src  = rendered.getChannelData(0);
    const W    = Math.round(rate * 0.05);
    const windows = [];
    for (let i = 0; i < src.length; i += W) {
      const end = Math.min(src.length, i + W);
      let sum = 0;
      for (let j = i; j < end; j++) sum += src[j] * src[j];
      windows.push(sum / (end - i));
    }
    const mean  = windows.reduce((a, b) => a + b, 0) / windows.length;
    const above = level => power => power > mean * 10 ** (level / 10);
    const first = windows.findIndex(above(SILENCE_DB));
    if (first < 0) return { buffer: rendered, loopStart: 0 };   // fichier muet

    const start  = first * W;
    const sound  = Math.min(src.length, (windows.findLastIndex(above(SILENCE_DB)) + 1) * W);
    const loud   = Math.min(src.length, (windows.findLastIndex(above(FADED_DB)) + 1) * W);
    const end    = Math.max(loud, sound - Math.round(Math.min(MAX_FADE_CUT_SECONDS * rate, (sound - start) * 0.1)));
    const length = end - start;

    // Le remplissage des encodeurs (MP3 : quelques dizaines de ms) n'est pas un
    // fondu : on le retire sans changer la jointure.
    const faded = cut || src.length - end > 0.15 * rate;
    const X = Math.floor(Math.min((faded ? SONG_CROSSFADE_SECONDS : SEAM_CROSSFADE_SECONDS) * rate, length * 0.1));

    const out = src.slice(start, end);
    for (let j = 0; j < X; j++) {
      const theta = ((j + 0.5) / X) * (Math.PI / 2);
      out[length - X + j] = out[length - X + j] * Math.cos(theta) + src[start + j] * Math.sin(theta);
    }
    const buffer = this.ctx.createBuffer(1, length, rate);
    buffer.copyToChannel(out, 0);
    return { buffer, loopStart: X / rate };
  }

  /**
   * Recoud la fin du buffer sur son début pour garantir une boucle sans clic.
   *
   * Le buffer rendu fait N trames ; on en produit L = N - X, où les X
   * premières trames sont un fondu à puissance constante entre le début et la
   * queue :
   *
   *   out[j] = src[j]·sin(θ) + src[L+j]·cos(θ),  θ = (j+½)/X · π/2,  j < X
   *   out[i] = src[i],                                               i ≥ X
   *
   * Au rebouclage, out[L-1] = src[L-1] enchaîne sur out[0] ≈ src[L] : la
   * continuité de la source est préservée. sin²+cos² = 1 conserve l'énergie,
   * ce qui est le bon choix pour des bruits d'ambiance non corrélés (un fondu
   * linéaire creuserait un trou de volume audible à chaque boucle).
   */
  _foldLoop(rendered, crossfadeSeconds) {
    const rate = rendered.sampleRate;
    const N    = rendered.length;
    const X    = Math.min(Math.floor(crossfadeSeconds * rate), Math.floor(N / 2));
    const L    = N - X;
    if (X < 1 || L < 1) return rendered;

    const src = rendered.getChannelData(0);
    const out = new Float32Array(L);
    out.set(src.subarray(0, L));

    for (let j = 0; j < X; j++) {
      const theta = ((j + 0.5) / X) * (Math.PI / 2);
      out[j] = src[j] * Math.sin(theta) + src[L + j] * Math.cos(theta);
    }

    const buf = this.ctx.createBuffer(1, L, rate);
    buf.copyToChannel(out, 0);
    return buf;
  }
}

window.AudioEngine = AudioEngine;
window.NEUTRAL_MIX = NEUTRAL_MIX;
window.normalizeMix = normalizeMix;
window.GRAPHIC_FREQUENCIES = GRAPHIC_FREQUENCIES;
