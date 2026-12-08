'use strict';
/* Together mode (동시시작) of the PURE practice page: the phones in one room start the song at the same moment from the
   same place, each playing its own part. The leader's phone opens a room (a 4-digit code) and its clock is the room's
   clock; the others join it over a WebRTC data channel straight between the phones (PeerJS; the public PeerJS server
   only introduces them, Google's STUN server tells a phone its public address, and no relay is offered: phones that
   cannot reach each other are told to use the same Wi-Fi).
   Only times, positions and commands cross, as JSON: ping {i, a} and pong {i, a, b} (clock), play {at, pos} (the
   leader's clock in ms when the song is at pos seconds) and stop. Each phone books its sound with Web Audio
   (AudioBufferSourceNode.start(when, offset)) at the leader's time, so the sound does not depend on when a message came.
   PeerJS (vendor/) is read only when a room is opened or joined. app.js wires this to the page; this file touches no
   element. */
window.PureTogether = (() => {
  const now = () => performance.timeOrigin + performance.now();   // this page's one clock (ms)
  const PREFIX = 'k3v9q-';   // peer ids share one space on the public server: this prefix and the room code (no team or song)
  const LEAD = 1500;         // the leader's play starts this long after the tap (ms)
  const GUARD = 0.12;        // a phone told too late starts this long from now (s), that much further on in the song
  const SLIP_MS = 4;         // the output clock moved this much against the page's clock since the booking: book again
  const FADE = 0.005;        // a booking anew hands over in this long (s): no click
  const JOIN_PINGS = 12, PLAY_PINGS = 10, PLAY_ROUNDS = 3, GOOD_RTT = 60;
  const PEERJS = 'vendor/peerjs-1.5.5.min.js';
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  // one STUN server and no TURN relay: the data goes straight between the phones or not at all
  const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
  const peerOpts = () => Object.assign({ debug: 0, config: { iceServers: ICE } }, window.PURE_PEER || {});   // a test puts its local server here
  let loading = null;
  function peerLib() {   // -> Promise of window.Peer, the script read once on first use
    if (window.Peer) return Promise.resolve(window.Peer);
    if (!loading) {
      loading = new Promise((ok, no) => {
        const s = document.createElement('script'); s.src = PEERJS;
        s.onload = () => (window.Peer ? ok(window.Peer) : no(new Error('peerjs')));
        s.onerror = () => { loading = null; s.remove(); no(new Error('peerjs')); };
        document.head.appendChild(s);
      });
    }
    return loading;
  }

  /* ---------- sound ---------- */
  class Engine {
    constructor() {
      this.slips = 0; this.fixes = 0; this.armed = false; this.ctx = null; this.out = null; this.buf = null; this.src = null;
      this.old = []; this.at = null; this.reads = []; this.seq = 0; this.decoding = null; this.onend = null; this.onstate = null;
    }
    context() {
      if (!this.ctx) {
        const C = window.AudioContext || window.webkitAudioContext;
        const ctx = this.ctx = new C({ latencyHint: 'interactive' });
        this.out = ctx.createGain(); this.out.connect(ctx.destination);
        ctx.addEventListener('statechange', () => {
          if (this.ctx !== ctx) return;
          // suspended or interrupted (a call, another app): a booked source would go on late from where it stopped, so
          // drop it; the phone asks for the ready tap again and books anew on the room's timeline
          this.reads = [];
          if (ctx.state !== 'running') { this.armed = false; this.stop(); }
          if (this.onstate) this.onstate();
        });
      }
      return this.ctx;
    }
    running() { return !!this.ctx && this.ctx.state === 'running'; }
    ready() { return this.armed && this.running(); }   // a tap woke it (wake) and it still runs
    async wake() {   // inside a tap: an iPhone makes sound only after one; 'playback' plays with the silent switch on
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ }
      const ctx = this.context();
      try { const s = ctx.createBufferSource(); s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate); s.connect(ctx.destination); s.start(); } catch (e) { /* ignore */ }
      try { await ctx.resume(); } catch (e) { /* stays suspended: the page asks again */ }
      // just resumed, the output timestamp is still the one from before (WebKit: off by as long as the context stood
      // still) or empty (Chromium), and a sound booked on it starts that far off: wait for a new one, then read anew
      for (let i = 0; i < 25 && this.ctx === ctx && ctx.state === 'running' && this.stale(); i++) await sleep(10);
      this.reads = [];
      this.armed = this.ctx === ctx && this.running();
      return this.armed;
    }
    stale() {   // no output timestamp from the last 100 ms (a browser without getOutputTimestamp: never)
      const c = this.ctx; if (!c.getOutputTimestamp) return false;
      const ts = c.getOutputTimestamp();
      return !(ts.performanceTime > 0 && performance.now() - ts.performanceTime < 100);
    }
    drop() { this.stop(); this.buf = null; this.seq++; }
    reset() {   // out of the room: no sound, no buffer, the context closed (the next room asks for a tap again)
      this.drop(); this.armed = false; this.reads = [];
      const c = this.ctx; this.ctx = null; this.out = null;
      if (c) { try { c.close(); } catch (e) { /* closed */ } }
    }
    async load(bytes) {   // the chosen file decoded; one decode at a time (about 86 MB each), the latest choice only
      this.drop(); const seq = this.seq;
      while (this.decoding) { try { await this.decoding; } catch (e) { /* that one failed */ } }
      if (seq !== this.seq) return false;
      const ctx = this.context();
      const p = this.decoding = new Promise((ok, no) => { const r = ctx.decodeAudioData(bytes, ok, no); if (r && r.catch) r.catch(no); });
      try { const buf = await p; if (seq !== this.seq || ctx !== this.ctx) return false; this.buf = buf; return true; }
      finally { if (this.decoding === p) this.decoding = null; }
    }
    /* When the output plays what. getOutputTimestamp gives (context time, performance time) of the sample at the output
       and moves in render steps, so it is read every frame and the median taken. Without it: currentTime plus the
       stated outputLatency (or baseLatency). */
    sample() {
      const c = this.ctx; if (!c || c.state !== 'running') return;
      const p = performance.now(); const ts = c.getOutputTimestamp ? c.getOutputTimestamp() : null;
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        const k = ts.performanceTime - ts.contextTime * 1000;
        this.reads.push({ how: 'ot', k, lat: k + c.currentTime * 1000 - p });   // render -> heard, as the timestamp says
      } else this.reads.push({ how: 'ct', k: p - c.currentTime * 1000, lat: 0 });
      if (this.reads.length > 31) this.reads.shift();
    }
    map() {   // -> { k, lat, how }: a sample at context time x is heard at performance.now() == k + x * 1000
      if (!this.reads.length) this.sample();
      const c = this.ctx; const last = this.reads[this.reads.length - 1];
      const how = last ? last.how : 'ct'; const rs = this.reads.filter((r) => r.how === how);
      const k0 = rs.length ? med(rs.map((r) => r.k)) : performance.now() - c.currentTime * 1000;
      if (how === 'ot') return { k: k0, lat: med(rs.map((r) => r.lat)), how };
      const lat = ((c.outputLatency || 0) || (c.baseLatency || 0)) * 1000;
      return { k: k0 + lat, lat, how };
    }
    play(localMs, pos) {   // pos (s) heard at this page's clock localMs; a time already gone starts that much further on
      this.stop();
      if (!this.buf || !this.ready() || !isFinite(localMs) || !isFinite(pos)) return false;
      const c = this.ctx; const m = this.map();
      let when = (localMs - performance.timeOrigin - m.k) / 1000;
      const soonest = c.currentTime + GUARD;
      if (when < soonest) { pos += soonest - when; when = soonest; }
      if (pos < 0 || pos >= this.buf.duration) return false;
      this.src = this.source(); this.src.s.start(when, pos);
      this.at = { when, pos, k: m.k }; this.slips = 0;
      return true;
    }
    source() {   // a buffer source through its own gain (for the hand-over of a booking anew)
      const s = this.ctx.createBufferSource(); s.buffer = this.buf; const g = this.ctx.createGain();
      s.connect(g); g.connect(this.out); const n = { s, g };
      s.onended = () => { if (this.src === n) { this.src = null; this.at = null; g.disconnect(); if (this.onend) this.onend(); } };
      return n;
    }
    /* After a dropout the context's clock is behind the page's clock (seen: WebKit on a Mac, every page at once, 25 ms),
       so the booked sound comes that much late. Called every frame: when the output timing has stayed more than SLIP_MS
       away for 0.3 s, a new source takes over a moment from now at the place the room's timeline has then, crossing
       over in FADE. */
    track() {
      const a = this.at; if (!a || !this.src) return;
      const slip = this.map().k - a.k;
      if (Math.abs(slip) < SLIP_MS) { this.slips = 0; return; }
      if (!this.slips) this.slips = performance.now();
      if (performance.now() - this.slips < 300) return;
      const when = a.when - slip / 1000;   // the same moment on the page's clock, in the context's time now
      const T = Math.max(this.ctx.currentTime + GUARD, when); const pos = a.pos + (T - when);
      if (pos >= this.buf.duration) return;
      const old = this.src; const n = this.source(); n.s.start(T, pos);
      n.g.gain.setValueAtTime(0, T); n.g.gain.linearRampToValueAtTime(1, T + FADE);
      old.g.gain.setValueAtTime(1, T); old.g.gain.linearRampToValueAtTime(0, T + FADE);
      old.s.onended = () => { old.g.disconnect(); this.old = this.old.filter((x) => x !== old); };
      try { old.s.stop(T + FADE); } catch (e) { /* ended */ }
      this.old.push(old); this.src = n; this.at = { when, pos: a.pos, k: a.k + slip }; this.slips = 0; this.fixes++;
    }
    stop() {   // every source of this engine, the one handing over included, silent now
      const all = this.old.concat(this.src ? [this.src] : []); this.src = null; this.at = null; this.old = [];
      for (const n of all) { n.s.onended = null; try { n.s.stop(); } catch (e) { /* not started */ } n.s.disconnect(); n.g.disconnect(); }
    }
    heardCtx() { return (performance.now() - this.map().k) / 1000; }
    started() { return !!this.at && this.heardCtx() >= this.at.when; }
    position() {   // the place in the song heard now (s), or null when nothing is booked
      if (!this.at) return null;
      return Math.min(this.buf.duration, this.at.pos + Math.max(0, this.heardCtx() - this.at.when));
    }
  }

  /* ---------- room ---------- */
  class Room {
    constructor(role, onChange) {
      this.role = role; this.onChange = onChange; this.state = role === 'leader' ? 'opening' : 'joining'; this.code = '';
      this.fail = null; this.peer = null; this.conns = new Map(); this.conn = null; this.plan = null; this.closed = false;
      this.offset = null; this.rtt = null; this.samples = 0; this.waits = new Map(); this.pingNo = 0; this.playNo = 0;
      this.lastPong = 0; this.timer = 0; this.onPlay = null; this.onStop = null; this.onHold = null;
    }
    changed() { if (!this.closed && this.onChange) this.onChange(); }
    failed(kind) {
      if (this.closed) return;
      this.fail = kind; this.state = 'failed'; this.close(true); if (this.onChange) this.onChange();
    }
    close(keep) {
      this.closed = true; this.playNo++; clearInterval(this.timer); clearTimeout(this.giveUp);
      for (const w of this.waits.values()) w(null); this.waits.clear();
      try { if (this.peer) this.peer.destroy(); } catch (e) { /* gone */ }
      if (!keep) this.onChange = null;
    }
    // the plan's start on this phone's clock: the leader's own; a singer's once the clock was measured for this plan
    localAt() { return !this.plan ? null : this.role === 'leader' ? this.plan.at : this.plan.off == null ? null : this.plan.at - this.plan.off; }

    /* leader */
    async open() {
      this.giveUp = setTimeout(() => { if (this.state === 'opening') this.failed('open'); }, 15000);
      this.timer = setInterval(() => this.changed(), 2000);   // the count of phones drops a phone that stopped asking
      try { await peerLib(); } catch (e) { this.failed('open'); return; }
      if (!this.closed) this.openAs(0);
    }
    openAs(tries) {
      this.code = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
      const peer = this.peer = new window.Peer(PREFIX + this.code, peerOpts());
      peer.on('open', () => { if (this.peer === peer && this.state === 'opening') { clearTimeout(this.giveUp); this.state = 'open'; this.changed(); } });
      peer.on('connection', (c) => this.welcome(c));
      peer.on('disconnected', () => {   // lost the introducing server: phones already in keep their channel; new ones need it
        setTimeout(() => { try { if (!this.closed && this.peer === peer && peer.disconnected && !peer.destroyed) peer.reconnect(); } catch (e) { /* later */ } }, 2000);
      });
      peer.on('error', (e) => {
        if (this.closed || this.peer !== peer) return;
        if (e.type === 'unavailable-id' && tries < 5) { peer.destroy(); this.openAs(tries + 1); return; }   // the code is taken
        if (this.state === 'opening') this.failed(e.type === 'browser-incompatible' ? 'browser' : 'open');
      });
    }
    welcome(c) {
      c.on('open', () => {
        this.conns.set(c, now()); this.changed();
        if (this.plan) c.send({ t: 'play', at: this.plan.at, pos: this.plan.pos });   // came in while the song plays
      });
      c.on('data', (d) => {
        if (d && d.t === 'ping') { this.conns.set(c, now()); c.send({ t: 'pong', i: d.i, a: d.a, b: now() }); }
      });
      const gone = () => { if (this.conns.delete(c)) this.changed(); };
      c.on('close', gone); c.on('error', gone);
    }
    count() { const t = now(); let n = 0; for (const seen of this.conns.values()) if (t - seen < 8000) n++; return n; }
    send(msg) { for (const c of this.conns.keys()) { try { c.send(msg); } catch (e) { /* closing */ } } }
    start(pos) { this.plan = { at: now() + LEAD, pos }; this.send({ t: 'play', at: this.plan.at, pos }); this.changed(); return this.plan; }
    halt() { this.plan = null; this.send({ t: 'stop' }); this.changed(); }

    /* member */
    async join(code) {
      this.code = code;
      this.giveUp = setTimeout(() => { if (this.state === 'joining') this.failed('timeout'); }, 12000);
      try { await peerLib(); } catch (e) { this.failed('net'); return; }
      if (this.closed) return;
      const peer = this.peer = new window.Peer(peerOpts());
      peer.on('open', () => {
        const c = this.conn = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' });
        c.on('open', async () => {
          clearTimeout(this.giveUp); this.state = 'joined'; this.lastPong = now(); this.changed();
          this.timer = setInterval(() => this.keep(), 2000);
          const m = await this.measure(JOIN_PINGS);
          if (m && !this.closed) { this.offset = m.off; this.rtt = m.rtt; this.samples = m.n; this.changed(); }
        });
        c.on('data', (d) => this.hear(d));
        c.on('close', () => this.lost()); c.on('error', () => this.lost());
      });
      peer.on('error', (e) => {
        if (this.state !== 'joining') return;
        this.failed(e.type === 'peer-unavailable' ? 'nosuch' : e.type === 'browser-incompatible' ? 'browser' : 'net');
      });
    }
    lost() { if (this.state === 'joined') { this.state = 'lost'; this.changed(); } }
    keep() {   // one ping every 2 s; none answered for 8 s: the leader is gone for now (a dead phone may never close the channel)
      if (this.closed) return;
      if (this.state === 'joined' && now() - this.lastPong > 8000) this.lost();
      this.ping(1500);   // still asked while lost: a phone back from the background finds the leader again
    }
    hear(d) {
      if (!d || typeof d !== 'object' || this.closed) return;
      if (d.t === 'pong') {
        this.lastPong = now();
        if (this.state === 'lost') {   // the leader answers again: a start that got no answer is measured for now
          this.state = 'joined'; this.changed();
          if (this.plan && this.plan.unanswered) this.gotPlay(this.plan);
        }
        const w = this.waits.get(d.i); if (w) { this.waits.delete(d.i); w(d); }
      } else if (d.t === 'play' && isFinite(d.at) && isFinite(d.pos)) this.gotPlay(d);
      else if (d.t === 'stop') { this.playNo++; this.plan = null; if (this.onStop) this.onStop(); this.changed(); }
    }
    ping(wait) {   // -> { rtt, off } or null; off = leader clock - this clock, assuming the two ways take as long
      const i = ++this.pingNo;
      return new Promise((ok) => {
        const t = setTimeout(() => { this.waits.delete(i); ok(null); }, wait);
        this.waits.set(i, (d) => { clearTimeout(t); if (!d) { ok(null); return; } const c = now(); ok({ rtt: c - d.a, off: d.b - (d.a + c) / 2 }); });
        try { this.conn.send({ t: 'ping', i, a: now() }); } catch (e) { clearTimeout(t); this.waits.delete(i); ok(null); }
      });
    }
    async measure(n) {   // n pings 20 ms apart -> { off, rtt, n } of the shortest round trip among these (not older ones), or null
      const got = (await Promise.all(Array.from({ length: n }, (_, k) => sleep(k * 20).then(() => this.ping(1000))))).filter(Boolean);
      if (!got.length) return null;
      const b = got.reduce((x, y) => (y.rtt < x.rtt ? y : x));
      return { off: b.off, rtt: b.rtt, n: got.length };
    }
    async gotPlay(d) {
      const no = ++this.playNo; const plan = this.plan = { at: d.at, pos: d.pos, off: null };
      if (this.onHold) this.onHold();                          // a sound still going stops now; "곧 시작"
      this.changed();
      // the clock again for this start: new samples only, a slow round trip measured again (at most PLAY_ROUNDS times)
      let best = null;
      for (let r = 0; r < PLAY_ROUNDS && !(best && best.rtt <= GOOD_RTT); r++) {
        const m = await this.measure(PLAY_PINGS);
        if (no !== this.playNo) return;                        // a newer start or a stop came meanwhile
        if (m && (!best || m.rtt < best.rtt)) best = m;
      }
      if (!best) { plan.unanswered = true; this.lost(); return; }   // no answer: no start on a guess; asked again when the leader answers (hear)
      plan.off = best.off; this.offset = best.off; this.rtt = best.rtt; this.samples = best.n;
      if (this.onPlay) this.onPlay();
      this.changed();
    }
  }

  return { Engine, Room, now, LEAD };
})();
