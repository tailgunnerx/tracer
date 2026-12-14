// Notification sounds for Desk. Each one is a short, quiet tone made by the browser's own
// audio, so nothing is downloaded and every sound here is original. They are grouped by feel.
(function () {
  // While a sound is being scheduled, its notes go through this volume control.
  let out = null;

  // One soft note. Optional extra partials (for bells), a gentle wobble, or a glide to another pitch.
  function tone(ctx, o) {
    const t = ctx.currentTime + (o.at || 0), dur = o.dur || 0.2, gain = o.gain || 0.05;
    [[1, 1]].concat(o.partials || []).forEach(function (p) {
      const osc = ctx.createOscillator(), amp = ctx.createGain();
      osc.type = o.type || 'sine';
      osc.frequency.setValueAtTime(o.f * p[0], t);
      if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to * p[0], t + dur);
      if (o.wob) {
        const lfo = ctx.createOscillator(), depth = ctx.createGain();
        lfo.frequency.value = 5.5;
        depth.gain.value = o.f * p[0] * o.wob;
        lfo.connect(depth);
        depth.connect(osc.frequency);
        lfo.start(t);
        lfo.stop(t + dur + 0.05);
      }
      amp.gain.setValueAtTime(0.0001, t);
      amp.gain.exponentialRampToValueAtTime(gain * p[1], t + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(amp);
      amp.connect(out || ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    });
  }

  // A soft rush of air that sweeps from one pitch to another.
  function whoosh(ctx, o) {
    const t = ctx.currentTime + (o.at || 0), dur = o.dur || 0.5, rate = ctx.sampleRate;
    const buffer = ctx.createBuffer(1, Math.ceil(rate * dur), rate), data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource(), filter = ctx.createBiquadFilter(), amp = ctx.createGain();
    src.buffer = buffer;
    filter.type = 'bandpass';
    filter.Q.value = 4;
    filter.frequency.setValueAtTime(o.from, t);
    filter.frequency.exponentialRampToValueAtTime(o.to, t + dur);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(o.gain || 0.05, t + dur * 0.35);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter);
    filter.connect(amp);
    amp.connect(out || ctx.destination);
    src.start(t);
  }

  const BELL = [[2.76, 0.5], [5.4, 0.25], [8.9, 0.12]];

  const groups = [
    { name: 'Gentle', sounds: [
      { id: 'soft-two-note', name: 'Soft two-note', play: function (c) {
        tone(c, { f: 1318.5, dur: 0.18, gain: 0.05 });
        tone(c, { f: 1760, at: 0.11, dur: 0.26, gain: 0.05 });
      } },
      { id: 'menu-blip', name: 'Menu blip', play: function (c) {
        tone(c, { f: 880, dur: 0.09, type: 'triangle', gain: 0.06 });
        tone(c, { f: 1318.5, at: 0.075, dur: 0.13, type: 'triangle', gain: 0.06 });
      } },
      { id: 'soft-flute', name: 'Soft flute', play: function (c) {
        tone(c, { f: 587.33, dur: 0.28, gain: 0.07, wob: 0.004 });
        tone(c, { f: 880, at: 0.2, dur: 0.4, gain: 0.07, wob: 0.004 });
      } },
      { id: 'harp-sparkle', name: 'Harp sparkle', play: function (c) {
        [523.25, 659.25, 783.99, 1046.5].forEach(function (f, i) {
          tone(c, { f: f, at: i * 0.07, dur: 0.22, type: 'triangle', gain: 0.05, partials: [[2, 0.3]] });
        });
      } },
      { id: 'sparkle-ping', name: 'Sparkle ping', play: function (c) {
        tone(c, { f: 1318.5, dur: 0.35, gain: 0.05, partials: [[2, 0.4]] });
        tone(c, { f: 1975.5, at: 0.05, dur: 0.25, gain: 0.02 });
      } },
      { id: 'hidden-door', name: 'Hidden door', play: function (c) {
        [493.88, 622.25, 739.99, 987.77].forEach(function (f, i) {
          tone(c, { f: f, at: i * 0.085, dur: 0.16, type: 'triangle', gain: 0.055 });
        });
        tone(c, { f: 1479.98, at: 0.4, dur: 0.4, gain: 0.045, wob: 0.003 });
      } },
    ] },
    { name: 'Fantasy', sounds: [
      { id: 'quest-bell', name: 'Quest bell', play: function (c) {
        tone(c, { f: 880, dur: 0.9, gain: 0.05, partials: BELL });
        tone(c, { f: 1318.5, at: 0.12, dur: 0.8, gain: 0.04, partials: BELL });
      } },
      { id: 'low-gong', name: 'Low gong', play: function (c) {
        tone(c, { f: 261.63, dur: 1.4, gain: 0.07, partials: [[2, 0.5], [2.76, 0.4], [4.1, 0.2]] });
      } },
      { id: 'whisper-rise', name: 'Whisper rise', play: function (c) {
        tone(c, { f: 659.25, dur: 0.22, gain: 0.05, wob: 0.004 });
        tone(c, { f: 783.99, at: 0.12, dur: 0.22, gain: 0.05, wob: 0.004 });
        tone(c, { f: 987.77, at: 0.24, dur: 0.4, gain: 0.05, wob: 0.004 });
      } },
    ] },
    { name: 'Sci-fi', sounds: [
      { id: 'comm-beeps', name: 'Comm beeps', play: function (c) {
        [1250, 1250, 1650].forEach(function (f, i) {
          tone(c, { f: f, at: i * 0.09, dur: 0.06, type: 'square', gain: 0.022 });
        });
      } },
      { id: 'energy-shimmer', name: 'Energy shimmer', play: function (c) {
        tone(c, { f: 500, to: 1500, dur: 0.5, gain: 0.045, wob: 0.01, partials: [[2, 0.3]] });
      } },
      { id: 'deep-pulse', name: 'Deep pulse', play: function (c) {
        tone(c, { f: 130, to: 90, dur: 0.35, gain: 0.09, partials: [[2, 0.5], [3, 0.25]] });
      } },
    ] },
    { name: 'Dark', sounds: [
      { id: 'coin-clink', name: 'Coin clink', play: function (c) {
        [3200, 3600, 2900].forEach(function (f, i) {
          tone(c, { f: f, at: i * 0.055, dur: 0.12, gain: 0.03, partials: [[1.5, 0.5], [2.3, 0.3]] });
        });
      } },
      { id: 'portal-whoosh', name: 'Portal whoosh', play: function (c) {
        whoosh(c, { from: 300, to: 2600, dur: 0.6, gain: 0.06 });
      } },
      { id: 'minor-bell', name: 'Minor bell', play: function (c) {
        tone(c, { f: 392, dur: 1, gain: 0.045, partials: BELL });
        tone(c, { f: 466.16, at: 0.05, dur: 1, gain: 0.04, partials: BELL });
      } },
    ] },
    { name: 'Retro', sounds: [
      { id: 'cursor-tick', name: 'Cursor tick', play: function (c) {
        tone(c, { f: 880, dur: 0.05, type: 'square', gain: 0.025 });
      } },
      { id: 'item-jingle', name: 'Item jingle', play: function (c) {
        [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach(function (f, i) {
          tone(c, { f: f, at: i * 0.06, dur: 0.09, type: 'square', gain: 0.026 });
        });
      } },
      { id: 'crystal-chime', name: 'Crystal chime', play: function (c) {
        [1568, 1975.5, 2349.3].forEach(function (f, i) {
          tone(c, { f: f, at: i * 0.06, dur: 0.5, gain: 0.035, partials: [[2, 0.2]] });
        });
      } },
    ] },
  ];

  const DEFAULT = 'soft-two-note';
  function find(id) {
    for (let g = 0; g < groups.length; g++) {
      for (let s = 0; s < groups[g].sounds.length; s++) {
        if (groups[g].sounds[s].id === id) return groups[g].sounds[s];
      }
    }
    return null;
  }
  // Plays a sound at a volume, where 1 is the level each sound was designed at.
  function play(sound, ctx, volume) {
    if (!sound || !(volume > 0)) return;
    const bus = ctx.createGain();
    bus.gain.value = volume;
    bus.connect(ctx.destination);
    out = bus;
    try { sound.play(ctx); } finally { out = null; }
  }
  window.DeskSounds = { groups: groups, find: find, play: play, DEFAULT: DEFAULT };
})();
