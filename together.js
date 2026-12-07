'use strict';
/* Together mode (동시시작) of the PURE practice page: the phones in one room start the song at the same moment from the
   same place, each playing its own part. The leader's phone opens a room (a 4-digit code) and its clock is the room's
   clock; the others join it over a WebRTC data channel (PeerJS; the public PeerJS server only introduces the phones).
   Only times, positions and commands cross, as JSON: ping {i, a} and pong {i, a, b} (clock), play {at, pos} (the
   leader's clock in ms when the song is at pos seconds) and stop. Each phone books its sound with Web Audio
   (AudioBufferSourceNode.start(when, offset)) at the leader's time, so the sound does not depend on when a message came.
   app.js wires this to the page; this file touches no element. */
window.PureTogether = (() => {
  const now = () => performance.timeOrigin + performance.now();   // this page's one clock (ms)
  const PREFIX = 'k3v9q-';   // peer ids share one space on the public server: this prefix and the room code (no team or song)
  const LEAD = 1500;         // the leader's play starts this long after the tap (ms)
  const GUARD = 0.12;        // a phone told too late starts this long from now (s), that much further on in the song
  const SLIP_MS = 4;         // the output clock moved this much against the page's clock since the booking: book again
  const JOIN_PINGS = 12, PLAY_PINGS = 10;
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const peerOpts = () => Object.assign({ debug: 0 }, window.PURE_PEER || {});   // a test puts its local server here

  /* ---------- sound ---------- */
  class Engine {
    constructor() { this.slips = 0; this.fixes = 0; this.armed = false; this.ctx = null; this.out = null; this.buf = null; this.src = null; this.at = null; this.reads = []; this.seq = 0; this.onend = null; this.onstate = null; }
    context() {
      if (!this.ctx) {
        const C = window.AudioContext || window.webkitAudioContext;
        this.ctx = new C({ latencyHint: 'interactive' });
        this.out = this.ctx.createGain(); this.out.connect(this.ctx.destination);
        this.ctx.addEventListener('statechange', () => {
          // suspended (a call, another app): a booked source would go on late from where it stopped, so drop it; the
          // phone asks for the ready tap again and books anew on the room's timeline
          this.reads = [];
          if (this.ctx.state !== 'running') { this.armed = false; this.stop(); }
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
      this.armed = this.running();
      return this.armed;
    }
    drop() { this.stop(); this.buf = null; this.seq++; }
    async load(bytes) {   // the chosen file decoded; the old buffer is let go first (about 80 MB each: one at a time)
      this.drop(); const seq = this.seq;
      const buf = await new Promise((ok, no) => { const p = this.context().decodeAudioData(bytes, ok, no); if (p && p.catch) p.catch(no); });
      if (seq !== this.seq) return false;
      this.buf = buf; return true;
    }
    /* When the output plays what. getOutputTimestamp gives (context time, performance time) of the sample at the output
       and moves in render steps, so it is read every frame and the median taken. A browser that also states a larger
       outputLatency than that timestamp implies (WebKit: about 3 ms implied, 16 ms stated on a Mac) gets the difference
       added. Without it: currentTime + outputLatency (or baseLatency). */
    sample() {
      const c = this.ctx; if (!c || c.state !== 'running') return;
      const p = performance.now(); const ts = c.getOutputTimestamp ? c.getOutputTimestamp() : null;
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        const k = ts.performanceTime - ts.contextTime * 1000;
        this.reads.push({ how: 'ot', k, lat: k + c.currentTime * 1000 - p });   // render -> heard, as the timestamp says
      } else this.reads.push({ how: 'ct', k: p - c.currentTime * 1000, lat: 0 });
      if (this.reads.length > 31) this.reads.shift();
    }
    map() {   // -> { k, extra, lat, how }: a sample at context time x is heard at performance.now() == k + x * 1000 + extra
      if (!this.reads.length) this.sample();
      const c = this.ctx; const last = this.reads[this.reads.length - 1];
      const how = last ? last.how : 'ct'; const rs = this.reads.filter((r) => r.how === how);
      const k = rs.length ? med(rs.map((r) => r.k)) : performance.now() - c.currentTime * 1000;
      const ol = (c.outputLatency || 0) * 1000;
      if (how === 'ot') { const lat = med(rs.map((r) => r.lat)); const extra = Math.max(0, ol - lat); return { k, extra, lat: lat + extra, how }; }
      const extra = ol || (c.baseLatency || 0) * 1000;
      return { k, extra, lat: extra, how };
    }
    play(localMs, pos) {   // pos (s) heard at this page's clock localMs; a time already gone starts that much further on
      this.stop();
      if (!this.buf || !this.ready()) return false;
      const c = this.ctx; const m = this.map();
      let when = (localMs - performance.timeOrigin - m.k - m.extra) / 1000;
      const soonest = c.currentTime + GUARD;
      if (when < soonest) { pos += soonest - when; when = soonest; }
      if (pos >= this.buf.duration) return false;
      const s = this.source(); s.start(when, pos);
      this.src = s; this.at = { when, pos, k: m.k + m.extra }; this.slips = 0;
      return true;
    }
    source() {
      const s = this.ctx.createBufferSource(); s.buffer = this.buf; s.connect(this.out);
      s.onended = () => { if (this.src === s) { this.src = null; this.at = null; if (this.onend) this.onend(); } };
      return s;
    }
    /* After a dropout the context's clock is behind the page's clock (measured: WebKit, every page at once, 25 ms), so
       the booked sound comes that much late. Called every frame: when the output timing has stayed more than SLIP_MS
       away for 0.3 s, a new source takes over a moment from now at the place the room's timeline has then. */
    track() {
      const a = this.at; if (!a || !this.src) return;
      const m = this.map(); const slip = m.k + m.extra - a.k;
      if (Math.abs(slip) < SLIP_MS) { this.slips = 0; return; }
      if (!this.slips) this.slips = performance.now();
      if (performance.now() - this.slips < 300) return;
      const when = a.when - slip / 1000;   // the same moment on the page's clock, in the context's time now
      const T = Math.max(this.ctx.currentTime + GUARD, when); const pos = a.pos + (T - when);
      if (pos >= this.buf.duration) return;
      const old = this.src; const s = this.source(); s.start(T, pos);
      old.onended = () => old.disconnect(); try { old.stop(T); } catch (e) { /* ended */ }
      this.src = s; this.at = { when, pos: a.pos, k: m.k + m.extra }; this.slips = 0; this.fixes++;
    }
    stop() {
      const s = this.src; this.src = null; this.at = null;
      if (s) { s.onended = null; try { s.stop(); } catch (e) { /* not started */ } s.disconnect(); }
    }
    heardCtx() { const m = this.map(); return (performance.now() - m.k - m.extra) / 1000; }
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
      this.offset = 0; this.rtt = null; this.samples = 0; this.relay = null; this.waits = new Map(); this.pingNo = 0; this.playNo = 0;
      this.lastPong = 0; this.timer = 0; this.onPlay = null; this.onStop = null; this.onHold = null;
    }
    changed() { if (!this.closed && this.onChange) this.onChange(); }
    failed(kind) {
      if (this.closed) return;
      this.fail = kind; this.state = 'failed'; this.close(true); if (this.onChange) this.onChange();
    }
    close(keep) {
      this.closed = true; clearInterval(this.timer); clearTimeout(this.giveUp);
      try { if (this.peer) this.peer.destroy(); } catch (e) { /* gone */ }
      if (!keep) this.onChange = null;
    }
    localAt() { return this.plan ? this.plan.at - this.offset : null; }   // the plan's start on this phone's clock

    /* leader */
    open() {
      this.giveUp = setTimeout(() => { if (this.state === 'opening') this.failed('open'); }, 15000);
      this.timer = setInterval(() => this.changed(), 2000);   // the count of phones drops a phone that stopped asking
      this.openAs(0);
    }
    openAs(tries) {
      this.code = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
      const peer = this.peer = new Peer(PREFIX + this.code, peerOpts());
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
    join(code) {
      this.code = code;
      const peer = this.peer = new Peer(peerOpts());
      this.giveUp = setTimeout(() => { if (this.state === 'joining') this.failed('timeout'); }, 12000);
      peer.on('open', () => {
        const c = this.conn = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' });
        c.on('open', async () => {
          clearTimeout(this.giveUp); this.state = 'joined'; this.lastPong = now(); this.changed();
          this.timer = setInterval(() => this.keep(), 2000);
          await this.measure(JOIN_PINGS);
          this.findRelay(c);
        });
        c.on('data', (d) => this.hear(d));
        c.on('close', () => this.lost()); c.on('error', () => this.lost());
      });
      peer.on('error', (e) => {
        if (this.state !== 'joining') return;
        this.failed(e.type === 'peer-unavailable' ? 'nosuch' : e.type === 'browser-incompatible' ? 'browser' : 'net');
      });
    }
    lost() { if (this.state === 'joined') { this.state = 'lost'; clearInterval(this.timer); this.changed(); } }
    keep() {   // one ping every 2 s; none answered for 8 s: the leader is gone (a dead phone may never close the channel)
      if (now() - this.lastPong > 8000) { this.lost(); return; }
      this.ping(1500);
    }
    hear(d) {
      if (!d || typeof d !== 'object') return;
      if (d.t === 'pong') { this.lastPong = now(); const w = this.waits.get(d.i); if (w) { this.waits.delete(d.i); w(d); } }
      else if (d.t === 'play' && typeof d.at === 'number' && typeof d.pos === 'number') this.gotPlay(d);
      else if (d.t === 'stop') { this.playNo++; this.plan = null; if (this.onStop) this.onStop(); this.changed(); }
    }
    ping(wait) {   // -> { rtt, off } or null; off = leader clock - this clock, assuming the two ways take as long
      const i = ++this.pingNo;
      return new Promise((ok) => {
        const t = setTimeout(() => { this.waits.delete(i); ok(null); }, wait);
        this.waits.set(i, (d) => { clearTimeout(t); const c = now(); ok({ rtt: c - d.a, off: d.b - (d.a + c) / 2 }); });
        try { this.conn.send({ t: 'ping', i, a: now() }); } catch (e) { clearTimeout(t); this.waits.delete(i); ok(null); }
      });
    }
    async measure(n) {   // n pings 20 ms apart; the offset of the shortest round trip among these (not older ones: clocks move)
      const got = (await Promise.all(Array.from({ length: n }, (_, k) => sleep(k * 20).then(() => this.ping(1000))))).filter(Boolean);
      if (got.length) { const b = got.reduce((x, y) => (y.rtt < x.rtt ? y : x)); this.offset = b.off; this.rtt = b.rtt; this.samples = got.length; }
      this.changed();
      return got.length;
    }
    async gotPlay(d) {
      const no = ++this.playNo;
      this.plan = { at: d.at, pos: d.pos };
      if (this.onHold) this.onHold();                          // a sound still going stops now; "곧 시작"
      this.changed();
      await this.measure(PLAY_PINGS);                          // the clock again, right before the start
      if (no === this.playNo && this.onPlay) this.onPlay();
    }
    async findRelay(c) {   // direct (same Wi-Fi) or through a TURN relay (longer and less even round trips)
      try {
        const st = await c.peerConnection.getStats(); let pair = null; const byId = new Map();
        st.forEach((r) => { byId.set(r.id, r); if (r.type === 'transport' && r.selectedCandidatePairId) pair = r.selectedCandidatePairId; });
        if (!pair) st.forEach((r) => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r.id; });
        const p = byId.get(pair); const loc = p && byId.get(p.localCandidateId), rem = p && byId.get(p.remoteCandidateId);
        if (loc || rem) this.relay = [loc, rem].some((x) => x && x.candidateType === 'relay');
      } catch (e) { /* unknown */ }
      this.changed();
    }
  }

  return { Engine, Room, now, LEAD };
})();
