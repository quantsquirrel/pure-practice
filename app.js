'use strict';
/* PURE part practice page. One <audio> plays the chosen mix; every frame the current notes of the engraved score
   (Verovio SVG, notes found by data-id) are coloured, the current bar gets a background, and the page follows along.
   With an encrypted build, every data file is AES-GCM sealed and opened here with the team password.
   In a together room (together.js) the sound comes from Web Audio at the room's booked time instead of the <audio>
   element; the page then reads the time, the playing state and the start from that engine (S.room set).
   Three screens after the lock: the team by generation (기수: members, cover songs, performances), the song's part
   list, the player. */
(() => {
  const $ = (s) => document.querySelector(s);
  const audio = $('#audio');
  const SVGNS = 'http://www.w3.org/2000/svg';
  const SPEEDS = [1, 0.9, 0.8, 0.7];
  const S = {
    cfg: null, key: null, meta: null, part: null, view: 'part', mode: 'focus', layout: 'narrow', speed: 1,
    notes: [], ons: [], measures: [], mons: [], times: {}, els: new Map(), active: new Set(), cur: -2, mrect: null,
    loop: null, loopArm: 0, loopA: -1, lastUser: 0, pendingSeek: null, blobs: new Map(), wake: null, seeking: false, ready: false,
    room: null, eng: new PureTogether.Engine(), tpos: 0,   // together: the room, its sound, where the song stands when silent
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('pure.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('pure.' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };
  const show = (id) => { for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id; window.scrollTo(0, 0); };
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const fmt = (t) => { t = Math.max(0, t || 0); return Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0'); };
  const upper = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= x) lo = m + 1; else hi = m; } return lo; };
  const setVh = () => document.documentElement.style.setProperty('--vh', window.innerHeight + 'px');

  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  function joinLead(list) {   // ['후렴 1', '후렴 2'] -> '후렴 1·2'
    const out = [];
    for (const x of list) {
      const m = /^(.*\S)\s+(\d+)$/.exec(x); const prev = out[out.length - 1];
      if (m && prev && prev.base === m[1]) prev.nums.push(m[2]);
      else out.push(m ? { base: m[1], nums: [m[2]] } : { base: x, nums: [] });
    }
    return out.map((o) => (o.nums.length ? o.base + ' ' + o.nums.join('·') : o.base)).join(', ');
  }
  function partLine(p) {
    if (p.key === 'VP') return p.enter ? p.enter + '마디(후렴 1)부터' : '';
    return p.lead && p.lead.length ? '주선율 ' + joinLead(p.lead) : '화음';
  }

  /* ---------- data (plain or sealed) ---------- */
  async function getBytes(rel) {
    const name = 'data/' + rel + (S.cfg.encrypted ? '.bin' : '');
    const r = await fetch(name + '?v=' + encodeURIComponent((S.cfg.salt || 'plain').slice(0, 8)));   // a re-sealed site never mixes with cached old files
    if (!r.ok) throw new Error(name + ' ' + r.status);
    const buf = await r.arrayBuffer();
    if (!S.cfg.encrypted) return buf;
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(buf, 0, 12) }, S.key, new Uint8Array(buf, 12));
  }
  const getText = async (rel) => new TextDecoder().decode(await getBytes(rel));

  async function deriveKey(pw) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(S.cfg.salt), iterations: S.cfg.iter, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
  }
  async function keyWorks(key) {
    try {
      const c = b64(S.cfg.check);
      const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: c.slice(0, 12) }, key, c.slice(12));
      return new TextDecoder().decode(out) === 'PURE-OK';
    } catch (e) { return false; }
  }
  async function savedKey() {
    const raw = store.get('key.' + S.cfg.salt, null);
    if (!raw) return null;
    try { const k = await crypto.subtle.importKey('raw', b64(raw), 'AES-GCM', true, ['decrypt']); return (await keyWorks(k)) ? k : null; }
    catch (e) { return null; }
  }

  /* ---------- start ---------- */
  async function boot() {
    setVh();
    window.addEventListener('resize', setVh);
    try { S.cfg = await (await fetch('config.json', { cache: 'no-store' })).json(); }
    catch (e) { document.body.textContent = '설정 파일을 읽지 못했습니다. 주소를 다시 확인해 주세요.'; return; }
    if (S.cfg.encrypted) {
      if (!(window.crypto && crypto.subtle)) { lockMsg('이 브라우저에서는 열 수 없습니다. https 주소로 열어 주세요.'); show('lock'); return; }
      S.key = await savedKey();
      if (!S.key) { show('lock'); if (location.hash === '#gayo') showGayo(); return; }
    }
    await afterUnlock();
  }
  function lockMsg(t) { const m = $('#lockMsg'); m.textContent = t; m.hidden = !t; }
  $('#lockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    lockMsg('');
    const btn = e.target.querySelector('button'); btn.disabled = true; btn.textContent = '확인 중…';
    try {
      const key = await deriveKey($('#pw').value);
      if (!(await keyWorks(key))) { lockMsg('비밀번호가 맞지 않습니다.'); return; }
      S.key = key;
      const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
      store.set('key.' + S.cfg.salt, btoa(String.fromCharCode(...raw)));
      await afterUnlock();
    } catch (err) { lockMsg('열지 못했습니다: ' + err.message); }
    finally { btn.disabled = false; btn.textContent = '열기'; }
  });

  async function afterUnlock() {
    S.meta = JSON.parse(await getText('meta.json'));
    document.title = S.meta.title + ' · ' + S.meta.team + ' 파트 연습';
    buildHome(); buildModes(); $('#together').hidden = false; render();
    $('#homeTop').hidden = !S.meta.generations;   // a site built before the generations: the part list is its first screen
    const want = decodeURIComponent(location.hash.slice(1));
    if (S.meta.parts.some((p) => p.key === want)) openPart(want);
    else if (want === 'gayo') showGayo();
    else if (S.meta.generations) showGens(); else show('home');
  }

  /* ---------- generations (기수): the first screen ---------- */
  // meta.json 'generations' (lab/phone/generations.json, checked by build_site.py): each generation's members and its
  // cover songs with where they were sung. The song this site holds opens the part list, and the part practised last
  // opens from here in one tap. The names come from the sealed data only: none is written in a page file.
  const CHEV = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
  const today = () => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime(); };   // this phone's date
  function dday(iso) {   // '2026-12-09' -> 'D-2' two days before, '오늘' on the day, '' after it
    const [y, m, d] = iso.split('-').map(Number);
    const days = Math.round((new Date(y, m - 1, d) - today()) / 864e5);
    return days > 0 ? 'D-' + days : days === 0 ? '오늘' : '';
  }
  let gensDay = 0;   // the date the first screen was drawn for
  function showGens() {
    gensDay = today();
    const last = S.meta.parts.find((p) => p.key === store.get('part', null));
    const song = (s) => {
      const here = s.title === S.meta.title;   // the song this site has the scores and the audio of
      const perfs = s.performances.map((p, i) => '<span class="p-lab">' + (i ? '' : '공연 이력') + '</span>' +
        '<span class="p-date">' + esc(p.date.replace(/-/g, '.')) + '</span><span>' + esc(p.name) + '</span>' +
        '<span class="p-d">' + dday(p.date) + '</span>').join('');
      const body = '<span class="s-title">' + esc(s.title) + '</span>' + (here ? '<span class="s-go">파트 연습' + CHEV + '</span>' : '') +
        (s.original ? '<span class="s-orig">' + esc(s.original) + ' 원곡</span>' : '') + (perfs ? '<span class="s-perf">' + perfs + '</span>' : '');
      return '<div class="songcard">' + (here ? '<button class="s-main" data-song>' + body + '</button>' : '<div class="s-main">' + body + '</div>') +
        (here && last ? '<button class="s-resume" data-resume="' + last.key + '"><span class="p-lab">최근 연습</span><span>' + esc(last.label) +
          '</span><span class="s-go">이어서' + CHEV + '</span></button>' : '') + '</div>';
    };
    const gen = (g) => {
      const planned = g.status === 'planned';
      return '<section class="' + (planned ? 'gen planned' : 'gen') + '"><header class="gen-head"><h2 class="gen-name">' + esc(g.name) + '</h2>' +
        '<span class="gen-state">' + (planned ? '예정' : '현재') + '</span></header>' +
        (g.members.length ? '<ul class="lineup" aria-label="멤버">' + g.members.map((m) => '<li><span class="l-name">' + esc(m.name) + '</span>' +
          '<span class="l-part">' + esc(m.part) + '</span></li>').join('') + '</ul>' : '') +
        (g.songs.length ? '<h3 class="gen-label">커버곡</h3>' + g.songs.map(song).join('') : '') + '</section>';
    };
    const box = $('#gensIn');
    box.innerHTML = '<div class="gens"><h1 class="mast"><img class="wordmark" src="wordmark.png" alt="PURE" width="861" height="280"></h1>' +
      S.meta.generations.map(gen).join('') +
      '<a class="gayo-entry" href="#gayo"><span class="ge-k">아카펠라가 처음인 친구에게</span><span class="ge-t">가요로 먼저 만나는 아카펠라</span>' +
      '<span class="ge-go">보기' + CHEV + '</span></a></div>';
    for (const el of box.querySelectorAll('[data-song]')) el.addEventListener('click', () => { buildHome(); show('home'); });
    for (const el of box.querySelectorAll('[data-resume]')) el.addEventListener('click', () => openPart(el.dataset.resume));
    show('gens');
  }
  $('#toGens').addEventListener('click', showGens);
  // a page left open on the first screen and looked at again on a later day: the days left are counted again
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.meta && !$('#gens').hidden && gensDay !== today()) showGens();
  });

  /* ---------- 가요: songs everyone knows, as a first taste of a-cappella (no password) ----------
     gayo.json (lab/phone/web, a page file, not sealed): shelves of pop songs with the original artist, how many parts
     the arrangement has and whether it has percussion. Titles only: the score files are not on the site. Opened from
     the lock screen or the first screen, or with the address ending in #gayo. */
  let gayoData = null;
  const yt = (q) => 'https://www.youtube.com/results?search_query=' + encodeURIComponent(q);
  async function showGayo() {
    $('#gayoBackText').textContent = S.meta ? (S.meta.generations ? '기수' : '파트') : '처음';
    const box = $('#gayoIn');
    if (!gayoData) {
      try { gayoData = await (await fetch('gayo.json', { cache: 'no-cache' })).json(); }
      catch (e) { box.innerHTML = '<div class="gayo"><p class="tip">목록을 불러오지 못했습니다. 잠시 뒤 다시 열어 주세요.</p></div>'; show('gayo'); return; }
    }
    const card = (g) => '<li class="gy-card"><div class="gy-row"><span class="gy-song">' + esc(g.title) + '</span>' +
      (g.starter ? '<span class="gy-badge">처음 불러 보기 좋은 곡</span>' : '') + '</div>' +
      '<span class="gy-orig">' + esc(g.original) + '</span>' +
      '<span class="gy-meta">' + g.parts + '파트' + (g.percussion ? ' · 퍼커션 있음' : '') + '</span>' +
      '<div class="gy-links"><a href="' + esc(yt(g.search)) + '" target="_blank" rel="noopener">원곡 듣기</a>' +
      '<a href="' + esc(yt(g.title + (/[가-힣]/.test(g.title) ? ' 아카펠라' : ' a cappella'))) + '" target="_blank" rel="noopener">아카펠라로 듣기</a></div></li>';
    box.innerHTML = '<div class="gayo"><p class="gy-kicker">찬양이 아닌 가요예요</p>' +
      '<h1 class="gy-title">가요로 먼저 만나는 아카펠라</h1>' +
      '<p class="gy-lead">아카펠라는 악기 없이 목소리만으로 부르는 노래예요. 베이스가 베이스 기타 소리를, 퍼커션이 입으로 드럼 소리를 맡고, ' +
      '나머지 목소리가 멜로디와 화음을 나눠 부릅니다.</p>' +
      '<p class="gy-lead">PURE는 찬양 아카펠라 팀이에요. 아래는 아카펠라가 어떤 음악인지 느껴 보라고 모아 둔 가요 편곡 목록이고, ' +
      '우리는 이런 편곡을 참고해 찬양을 새로 만듭니다. 아는 노래부터 들어 보세요.</p>' +
      gayoData.shelves.map((sh) => '<section class="gy-shelf"><h2 class="gy-shelf-name">' + esc(sh.name) + '</h2><ul class="gy-list">' +
        sh.songs.map(card).join('') + '</ul></section>').join('') +
      '<section class="gy-end"><h2>이렇게 찬양도 만들어요</h2>' +
      '<p class="gy-lead">우리 팀의 첫 찬양 「예수님」도 이렇게 목소리만으로 편곡해 불렀어요. 다음 찬양은 함께 만들어요. ' +
      '같이 불러 보고 싶다면 PURE 멤버에게 말을 걸어 주세요.</p>' +
      '<p class="tip">\'파트\'는 한 사람(또는 한 무리)이 맡는 목소리 줄 하나예요. 악보 파일은 팀 안에서 참고용으로만 봅니다.</p></section></div>';
    show('gayo');
  }
  function leaveGayo() {
    if (location.hash === '#gayo') history.replaceState(null, '', location.pathname + location.search);
    if (!S.meta) show('lock'); else if (S.meta.generations) showGens(); else show('home');
  }
  $('#gayoBack').addEventListener('click', leaveGayo);
  window.addEventListener('hashchange', () => {
    if (location.hash === '#gayo') { if ($('#gayo').hidden) showGayo(); }
    else if (!$('#gayo').hidden && !location.hash) leaveGayo();   // the browser's back from #gayo
  });

  function buildHome() {
    const box = $('#homeIn'); const last = store.get('part', null);
    const chev = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
    box.innerHTML = '<div class="home"><h1 class="song">' + esc(S.meta.title) + '</h1>' +
      '<p class="song-sub">남성 5파트 아카펠라, ' + S.meta.bars + '마디, ♩=' + S.meta.bpm + '</p>' +
      '<ul class="parts">' + S.meta.parts.map((p) => '<li><button data-part="' + p.key + '">' +
        '<span class="pname">' + esc(p.label) + (p.key === last ? '<span class="precent">최근 연습</span>' : '') + '</span>' +
        '<span class="prange">' + esc(p.range || '') + '</span>' + chev +
        '<span class="plead">' + esc(partLine(p)) + '</span></button></li>').join('') + '</ul>' +
      '<p class="tip">재생하면 지금 부를 음에 색이 들어오고 악보가 따라 내려갑니다. 마디를 누르면 그 마디로 갑니다. ' +
      '음역은 실제로 나는 음 높이입니다.<br>Safari 공유 버튼의 \'홈 화면에 추가\'로 앱처럼 쓸 수 있어요.</p></div>';
    for (const el of box.querySelectorAll('[data-part]')) el.addEventListener('click', () => openPart(el.dataset.part));
  }
  function buildModes() {
    const nav = $('#modes'); nav.innerHTML = '';
    for (const m of S.meta.modes) {
      const b = document.createElement('button'); b.textContent = m.label; b.dataset.mode = m.key;
      b.addEventListener('click', () => setMode(m.key));
      nav.appendChild(b);
    }
  }

  /* ---------- part, score ---------- */
  async function openPart(key) {
    S.part = key; store.set('part', key);
    history.replaceState(null, '', '#' + key);
    const p = S.meta.parts.find((x) => x.key === key);
    $('#partName').textContent = p.label;
    $('#songName').textContent = S.meta.title;
    S.view = 'part'; S.loop = null; S.loopArm = 0; updateLoopInfo();
    S.layout = store.get('layout', null) || (window.innerWidth >= 700 ? 'wide' : 'narrow');
    for (const [rel, url] of S.blobs) if (!rel.startsWith('audio/' + key + '_') && !rel.startsWith('audio/full.')) { URL.revokeObjectURL(url); S.blobs.delete(rel); }
    audio.pause(); S.ready = false; $('#play').disabled = true; modeSeq++;   // an audio file of the last part still coming is dropped
    $('#seek').max = String(S.meta.seconds);   // until the audio says its length: a tap past 100 s is not held at the end
    show('player'); setVh();
    await loadScore();
    await setMode(store.get('mode', 'focus'), true);
  }

  async function loadScore() {
    const which = S.view === 'all' ? 'ALL' : S.part;
    $('#loading').textContent = '악보를 불러오는 중…'; $('#loading').hidden = false;
    try {
      if (!S.times[which]) S.times[which] = JSON.parse(await getText('time_' + which + '.json'));
      const svg = await getText('score_' + which + '_' + S.layout + '.svg');
      const tm = S.times[which];
      $('#score').innerHTML = svg;
      if (which === 'ALL') {   // abc2xml writes each section mark into every part: keep the one above the top staff
        for (const m of $('#score').querySelectorAll('g.measure')) [...m.querySelectorAll('g.reh')].slice(1).forEach((r) => r.remove());
      }
      S.notes = tm.notes; S.ons = tm.notes.map((n) => n[1]);
      S.measures = tm.measures; S.mons = tm.measures.map((m) => m[2]);
      S.els = new Map(); S.active = new Set(); S.cur = -2; S.mrect = null;
      $('#view').textContent = S.view === 'all' ? '내 파트' : '전체 악보';
      $('#size').textContent = S.layout === 'narrow' ? '작게' : '크게';
      paintLoop();
      $('#loading').hidden = true;
      tick(true);
    } catch (err) { $('#loading').textContent = '악보를 열지 못했습니다: ' + err.message; }
  }
  function el(id) {
    let e = S.els.get(id);
    if (e === undefined) { e = $('#score').querySelector('[data-id="' + id + '"]'); S.els.set(id, e); }
    return e;
  }
  function rectIn(g, cls) {
    const bb = g.getBBox(); const pad = Math.max(bb.height * 0.04, 30);
    const r = document.createElementNS(SVGNS, 'rect');
    r.setAttribute('x', bb.x - pad * 0.5); r.setAttribute('y', bb.y - pad);
    r.setAttribute('width', bb.width + pad); r.setAttribute('height', bb.height + pad * 2);
    r.setAttribute('rx', pad); r.setAttribute('class', cls);
    g.insertBefore(r, g.firstChild);
    return r;
  }

  /* ---------- audio ---------- */
  // AAC in MP4 (meta.json 'audio': 'm4a'), which seeks to the sample; a site built before that has VBR MP3
  const audioRel = (mode) => (mode === 'full' ? 'audio/full' : 'audio/' + S.part + '_' + mode) + '.' + (S.meta.audio || 'mp3');
  const AUDIO_LOADING = '음원을 불러오는 중…', AUDIO_FAIL = '음원을 열지 못했습니다: ';
  let modeSeq = 0;   // the latest audio choice (a mode, or a part opened); a slower earlier fetch must not touch the page
  function audioCover(text) {   // the cover over the score while an audio file is fetched; a score message is left alone
    const l = $('#loading');
    if (text) { l.textContent = text; l.hidden = false; }
    else if (l.textContent === AUDIO_LOADING || l.textContent.startsWith(AUDIO_FAIL)) l.hidden = true;
  }
  async function audioUrl(rel) {
    if (!S.cfg.encrypted) return 'data/' + rel;
    if (S.blobs.has(rel)) return S.blobs.get(rel);
    const url = URL.createObjectURL(new Blob([await getBytes(rel)], { type: rel.endsWith('.m4a') ? 'audio/mp4' : 'audio/mpeg' }));
    S.blobs.set(rel, url);
    return url;
  }
  function applySrc(url, keepTime, wasPlaying) {
    S.pendingSeek = keepTime; S.ready = false;
    audio.defaultPlaybackRate = S.speed;
    audio.src = url;
    audio.preservesPitch = true; audio.webkitPreservesPitch = true;
    audio.load();
    $('#play').disabled = false;
    if (wasPlaying) play();
  }
  async function setMode(mode, first) {
    const seq = ++modeSeq;
    S.mode = mode; store.set('mode', mode);
    for (const b of $('#modes').children) b.classList.toggle('on', b.dataset.mode === mode);
    if (S.room) { loadTogether(seq); return; }
    // where to carry on is read when the new file is put in, not when the button was pressed: a sealed file still being
    // fetched leaves the old one playing meanwhile
    const apply = (url) => { audioCover(''); applySrc(url, first ? 0 : audioTime(), !audio.paused); prefetch(); };
    const rel = audioRel(mode);
    const cached = S.cfg.encrypted ? S.blobs.get(rel) : 'data/' + rel;
    if (cached) { apply(cached); return; }
    audioCover(AUDIO_LOADING);
    let url;
    try { url = await audioUrl(rel); }
    catch (err) { if (seq === modeSeq) audioCover(AUDIO_FAIL + err.message); return; }
    if (seq === modeSeq) apply(url);
  }
  let prefetching = false;
  async function prefetch() {
    if (prefetching) return; prefetching = true;
    try {
      for (const m of S.meta.modes) {
        const rel = audioRel(m.key);
        if (S.cfg.encrypted) { if (!S.blobs.has(rel)) await audioUrl(rel).catch(() => null); }   // fetched again when chosen
        else await fetch('data/' + rel).then((r) => r.blob()).catch(() => null);
      }
    } finally { prefetching = false; }
  }
  audio.addEventListener('loadedmetadata', () => {
    if (S.pendingSeek != null) { try { audio.currentTime = S.pendingSeek; } catch (e) { /* retried on next seek */ } S.pendingSeek = null; }
    audio.playbackRate = S.speed; S.ready = true;
    $('#seek').max = String(audio.duration || S.meta.seconds);
  });
  let toastTimer = 0;
  function toast(text) {
    const t = $('#toast'); t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
  }
  async function play() {
    if (!audio.src) return;
    try { await audio.play(); }
    catch (e) { if (e.name !== 'AbortError') toast('재생이 막혔습니다. ▶를 한 번 더 눌러 주세요.'); }
  }
  audio.addEventListener('play', () => { $('#play').classList.add('is-playing'); $('#play').setAttribute('aria-label', '일시정지'); wakeOn(); });
  audio.addEventListener('pause', () => { $('#play').classList.remove('is-playing'); $('#play').setAttribute('aria-label', '재생'); wakeOff(); });
  async function wakeOn() {
    try { if ('wakeLock' in navigator && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => { S.wake = null; }); } }
    catch (e) { /* not supported */ }
  }
  function wakeOff() { try { if (S.wake) S.wake.release(); } catch (e) { /* ignore */ } S.wake = null; }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (!audio.paused || S.room)) wakeOn(); });

  /* ---------- time ---------- */
  // the time the page shows: a seek waiting for the file to load (a new audio mode, or a tap before the first load)
  // counts already, so the bar box does not jump to the start meanwhile
  const audioTime = () => (S.room ? togetherTime() : S.pendingSeek != null ? S.pendingSeek : (audio.currentTime || 0));
  const paused = () => (S.room ? !S.eng.at : audio.paused);
  const scoreTime = () => audioTime() - S.meta.countIn;
  function seekScore(t) {
    if (S.room) { groupSeek(t); return; }
    const a = Math.max(0, t + S.meta.countIn);
    if (audio.readyState >= 1) { audio.currentTime = a; S.pendingSeek = null; } else S.pendingSeek = a;
    S.lastUser = 0;
    tick(true, t);
  }
  // the full score while the singer hears their own part ("my part louder", "my part only"): only that part's notes
  // light up (time_ALL.json gives each note its part; a site built before that has none and lights every part)
  const ownOnly = () => (S.view === 'all' && (S.mode === 'focus' || S.mode === 'solo') ? S.part : null);
  function tick(force, tOverride) {
    if (!S.meta || $('#player').hidden) return;
    // 30 ms ahead: covers seek rounding at bar lines and the phone's audio output delay
    const t = (tOverride != null ? tOverride : scoreTime()) + 0.03;
    // past the loop: go back first and let that seek draw the frame (drawing this one after it left the bar label of
    // the time outside the loop on screen)
    if (S.loop && !audio.paused && (t >= S.loop.end || t < S.loop.start - 0.5)) { seekScore(S.loop.start); return; }
    const want = new Set(); const only = ownOnly();
    if (t >= 0) {
      const i = upper(S.ons, t) - 1;
      for (let j = i; j >= 0 && S.notes[j][1] > t - 8; j--) {
        const n = S.notes[j];
        if (n[2] > t && (!only || !n[3] || n[3] === only)) want.add(n[0]);
      }
    }
    for (const id of S.active) if (!want.has(id)) { const e = el(id); if (e) e.classList.remove('on'); }
    for (const id of want) if (!S.active.has(id)) { const e = el(id); if (e) e.classList.add('on'); }
    S.active = want;
    const mi = t < 0 ? -1 : upper(S.mons, t) - 1;
    if (mi !== S.cur || force) { S.cur = mi; markBar(mi); follow(force); }
    else if (!paused()) follow(false);
    $('#barNow').textContent = mi < 0 ? '준비' : S.measures[mi][1] + '마디';
    const dur = audio.duration || S.meta.seconds;
    $('#timeNow').textContent = fmt(audioTime()) + ' / ' + fmt(dur);
    if (!S.seeking) $('#seek').value = String(audioTime());
  }
  function markBar(mi) {
    if (S.mrect) { S.mrect.remove(); S.mrect = null; }
    if (mi < 0) return;
    const g = el(S.measures[mi][0]);
    if (g) S.mrect = rectIn(g, 'mhl');
  }
  function follow(force) {
    const wrap = $('#scoreWrap'); const btn = $('#follow');
    if (S.cur < 0) { if (force) wrap.scrollTo({ top: 0 }); btn.hidden = true; return; }
    const g = el(S.measures[S.cur][0]); if (!g) return;
    const r = g.getBoundingClientRect(); const c = wrap.getBoundingClientRect();
    // in view: inside the band from 6% to 82% of the score area, or as far into it as scrolling can bring it (the first
    // system at the top, the last at the bottom); a bar taller than the band (full score) only needs its top in the band
    const hi = c.top + c.height * 0.06, lo = c.top + c.height * 0.82;
    const atTop = wrap.scrollTop <= 1, atEnd = wrap.scrollTop + wrap.clientHeight >= wrap.scrollHeight - 1;
    const topOk = r.top >= hi || (atTop && r.top >= c.top);
    const bottomOk = r.bottom <= lo || (atEnd && r.bottom <= c.bottom) || (r.height > lo - hi && r.top <= c.top + c.height * 0.3);
    const inView = topOk && bottomOk;
    if (inView) { btn.hidden = true; return; }
    if (!force && performance.now() - S.lastUser < 3500) {
      btn.style.bottom = ($('footer.dock').getBoundingClientRect().height + 14) + 'px';   // just above the bottom dock
      btn.hidden = paused(); return;
    }
    const top = wrap.scrollTop + (r.top - c.top) - c.height * 0.16;
    wrap.scrollTo({ top, behavior: force ? 'auto' : 'smooth' });
    btn.hidden = true;
  }
  function frame() {
    requestAnimationFrame(frame);   // book the next frame first: an error in this one must not stop the page following the audio
    if (S.room) { S.eng.sample(); S.eng.track(); roomFrame(); }
    tick(false);
  }

  /* ---------- loop ---------- */
  function paintLoop() {
    for (const r of document.querySelectorAll('#score rect.lhl')) r.remove();
    let a = -1, b = -1;
    if (S.loop) { a = S.loop.a; b = S.loop.b; } else if (S.loopArm === 2) { a = b = S.loopA; }
    for (let i = a; i >= 0 && i <= b; i++) { const g = el(S.measures[i][0]); if (g) rectIn(g, 'lhl'); }
    if (S.mrect) { const g = S.mrect.parentNode; S.mrect.remove(); S.mrect = g ? rectIn(g, 'mhl') : null; }
  }
  function updateLoopInfo() {
    const box = $('#loopInfo'); $('#loop').classList.toggle('on', !!(S.loop || S.loopArm));
    if (!S.loop && !S.loopArm) { box.hidden = true; return; }
    box.hidden = false;
    const n = (i) => S.measures[i][1];
    box.textContent = S.loop ? n(S.loop.a) + '–' + n(S.loop.b) + '마디 반복 중'
      : S.loopArm === 1 ? '반복할 첫 마디를 악보에서 누르세요' : n(S.loopA) + '마디부터, 끝 마디를 누르세요';
    const x = document.createElement('button'); x.textContent = S.loop ? '해제' : '취소';
    x.addEventListener('click', () => { S.loop = null; S.loopArm = 0; paintLoop(); updateLoopInfo(); });
    box.appendChild(x);
  }
  function pickLoopBar(mi) {
    if (S.loopArm === 1) { S.loopA = mi; S.loopArm = 2; paintLoop(); updateLoopInfo(); return; }
    let a = S.loopA, b = mi; if (b < a) [a, b] = [b, a];
    const end = b + 1 < S.measures.length ? S.measures[b + 1][2] : S.meta.seconds - S.meta.countIn;
    S.loop = { a, b, start: S.measures[a][2], end };
    S.loopArm = 0; paintLoop(); updateLoopInfo(); seekScore(S.loop.start);
  }

  /* ---------- controls ---------- */
  $('#play').addEventListener('click', () => {
    if (S.room) { if (S.room.role === 'leader') { if (S.room.plan) groupStop(); else groupPlay(); } return; }
    if (audio.paused) play(); else audio.pause();
  });
  $('#toStart').addEventListener('click', () => seekScore(S.loop ? S.loop.start : -S.meta.countIn));
  $('#prevBar').addEventListener('click', () => {
    const t = scoreTime(); let mi = upper(S.mons, t) - 1;
    if (mi >= 0 && t - S.mons[mi] < 0.8) mi--;
    seekScore(mi >= 0 ? S.mons[mi] : -S.meta.countIn);
  });
  $('#nextBar').addEventListener('click', () => { const mi = upper(S.mons, scoreTime()); if (mi < S.mons.length) seekScore(S.mons[mi]); });
  $('#loop').addEventListener('click', () => {
    if (S.loop || S.loopArm) { S.loop = null; S.loopArm = 0; } else S.loopArm = 1;
    paintLoop(); updateLoopInfo();
  });
  $('#speed').addEventListener('click', () => {
    S.speed = SPEEDS[(SPEEDS.indexOf(S.speed) + 1) % SPEEDS.length];
    audio.defaultPlaybackRate = S.speed; audio.playbackRate = S.speed;
    $('#speed').textContent = '속도 ' + S.speed.toFixed(1) + '×';
  });
  const seek = $('#seek');
  seek.addEventListener('input', () => { S.seeking = true; $('#timeNow').textContent = fmt(+seek.value) + ' / ' + fmt(audio.duration || S.meta.seconds); });
  seek.addEventListener('change', () => { S.seeking = false; seekScore(+seek.value - S.meta.countIn); });
  $('#view').addEventListener('click', () => { S.view = S.view === 'all' ? 'part' : 'all'; loadScore(); });
  $('#size').addEventListener('click', () => { S.layout = S.layout === 'narrow' ? 'wide' : 'narrow'; store.set('layout', S.layout); loadScore(); });
  $('#back').addEventListener('click', () => { audio.pause(); history.replaceState(null, '', location.pathname + location.search); buildHome(); show('home'); });
  $('#follow').addEventListener('click', () => { S.lastUser = 0; follow(true); });
  function barAt(x, y) {   // empty staff space is not a hit target in SVG, so find the bar by its box
    let best = -1, bestD = Infinity;
    for (let i = 0; i < S.measures.length; i++) {
      const g = el(S.measures[i][0]); if (!g) continue;
      const r = g.getBoundingClientRect();
      if (y < r.top - 8 || y > r.bottom + 8) continue;
      const d = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      const score = d * 1000 + Math.abs(x - (r.left + r.right) / 2);   // inside beats near; then the nearer centre
      if (d <= 24 && score < bestD) { bestD = score; best = i; }
    }
    return best;
  }
  $('#score').addEventListener('click', (e) => {
    if (S.room && S.room.role !== 'leader') return;   // the leader picks where everyone starts
    const mi = barAt(e.clientX, e.clientY); if (mi < 0) return;
    if (S.loopArm) pickLoopBar(mi); else seekScore(S.measures[mi][2]);
  });
  const touched = () => { S.lastUser = performance.now(); };
  for (const ev of ['touchstart', 'wheel', 'mousedown']) $('#scoreWrap').addEventListener(ev, touched, { passive: true });
  document.addEventListener('keydown', (e) => {
    if ($('#player').hidden || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); $('#play').click(); }
    else if (e.code === 'ArrowLeft') $('#prevBar').click();
    else if (e.code === 'ArrowRight') $('#nextBar').click();
  });
  window.addEventListener('hashchange', () => {
    const want = decodeURIComponent(location.hash.slice(1));
    if (S.meta && want !== S.part && S.meta.parts.some((p) => p.key === want)) openPart(want);
  });

  /* ---------- together (동시시작, together.js) ---------- */
  // where the room's song is now: the sound this phone plays, else the room's timeline (a phone not ready yet still
  // follows), else where it stopped
  function togetherTime() {
    const p = S.eng.position(); if (p != null) return p;
    const r = S.room, at = r.localAt();
    if (at != null && PureTogether.now() > at) return Math.min(S.meta.seconds, r.plan.pos + (PureTogether.now() - at) / 1000);
    return r.plan ? r.plan.pos : S.tpos;
  }
  function songOver() {   // the room's timeline has passed the end (also on a phone whose own sound never started)
    const r = S.room, at = r && r.localAt();
    return at != null && r.plan.pos + (PureTogether.now() - at) / 1000 >= S.meta.seconds + 0.3;
  }
  async function loadTogether(seq) {   // the chosen file decoded into the engine, then onto the room's timeline
    S.eng.drop(); render();
    const rel = audioRel(S.mode);
    audioCover(AUDIO_LOADING);
    try {
      const bytes = S.blobs.has(rel) ? await (await fetch(S.blobs.get(rel))).arrayBuffer() : await getBytes(rel);
      if (seq !== modeSeq || !S.room) return;
      if (!(await S.eng.load(bytes)) || seq !== modeSeq || !S.room) return;
    } catch (err) { if (seq === modeSeq) audioCover(AUDIO_FAIL + err.message); return; }
    audioCover('');
    joinPlan();
  }
  function joinPlan() {   // book this phone's sound on the room's timeline, if it can sound now (late: further on)
    const r = S.room;
    if (r && r.plan && r.localAt() != null && S.eng.buf && S.eng.ready()) S.eng.play(r.localAt(), r.plan.pos);
    render();
  }
  // leader: every phone from S.tpos (the start again once the song has ended), a moment from now. The command goes
  // out whether or not this phone's own file is decoded or its sound is on: it joins its own room when it can
  function groupPlay() {
    if (!S.room) return;
    if (S.tpos >= S.meta.seconds - 0.05) S.tpos = 0;
    S.room.start(S.tpos);
    if (!S.eng.ready()) S.eng.wake().then((ok) => { if (!ok) toast('이 폰의 소리를 켜지 못했습니다. 준비를 눌러 주세요.'); joinPlan(); });
    joinPlan();
  }
  function groupStop() { S.tpos = audioTime(); S.room.halt(); S.eng.stop(); render(); }
  function groupSeek(t) {   // leader: a bar, ◀ ▶, 처음 or the seek bar sets where everyone starts; playing, all start there anew
    if (S.room.role !== 'leader') return;
    S.tpos = Math.max(0, t + S.meta.countIn); S.lastUser = 0;
    if (S.room.plan) groupPlay();
    tick(true, t);
  }
  S.eng.onend = () => { S.tpos = S.meta.seconds; if (S.room) S.room.plan = null; render(); };
  S.eng.onstate = () => render();
  function enterRoom(role, code) {
    audio.pause(); S.loop = null; S.loopArm = 0; S.tpos = 0; $('#tgMsg').hidden = true;
    const r = S.room = new PureTogether.Room(role, () => { if (S.room === r) roomChanged(); });
    r.onPlay = joinPlan;
    r.onStop = () => { S.tpos = audioTime(); S.eng.stop(); render(); };
    r.onHold = () => { S.eng.stop(); render(); };
    if (role === 'leader') r.open(); else r.join(code);
    wakeOn(); render();
  }
  function roomChanged() {
    const r = S.room;
    if (r.state === 'failed') {   // back to where the singer was, with what went wrong and what to try
      S.room = null; S.eng.reset(); wakeOff();
      const m = $('#tgMsg'); m.hidden = false;
      m.textContent = r.fail === 'nosuch' ? '방 ' + r.code + '을 찾지 못했습니다. 코드와 와이파이를 확인하고 다시 시도해 주세요.'
        : r.fail === 'browser' ? '이 브라우저는 함께 연습을 지원하지 않습니다. Safari나 Chrome으로 열어 주세요.'
        : r.fail === 'open' ? '방을 열지 못했습니다. 같은 와이파이(인터넷)에 연결됐는지 확인하고 다시 시도해 주세요.'
        : '연결하지 못했습니다. 같은 와이파이인지 확인하고 다시 시도해 주세요.';
      if (r.role !== 'leader') { $('#tgForm').hidden = false; $('#tgCode').value = r.code; }
      if ($('#home').hidden) { buildHome(); show('home'); }
    }
    render();
  }
  function leaveRoom() {
    const pos = audioTime(); const r = S.room;
    S.room = null; r.close(); S.eng.reset(); wakeOff();
    $('#tgForm').hidden = true;
    $('#play').classList.remove('is-playing'); $('#play').setAttribute('aria-label', '재생');
    if (!$('#player').hidden) { S.pendingSeek = pos; setMode(S.mode); }   // alone again, from where the room was
    render();
  }
  let roomShown = '';
  function roomFrame() {   // the "곧 시작" cover and the room line move with time, not with events
    if (S.room.plan && songOver()) { S.eng.stop(); S.room.plan = null; S.tpos = S.meta.seconds; }
    const k = roomLine() + '|' + soon() + '|' + $('#player').hidden + '|' + roomDiag();
    if (k !== roomShown) render();
  }
  function soon() {   // booked and not heard yet, or the room's start still ahead
    const r = S.room; if (!r || !r.plan) return false;
    if (S.eng.at) return !S.eng.started();
    const at = r.localAt();
    return at == null ? r.state === 'joined' : PureTogether.now() < at;   // a singer still measuring the clock: soon
  }
  function roomLine() {
    const r = S.room, e = S.eng; if (!r) return '';
    const playing = e.at && e.started();
    if (r.role === 'leader') {
      if (r.state === 'opening') return '방을 여는 중…';
      return '방 ' + r.code + ' · 들어온 폰 ' + r.count() + '대' + (soon() ? ' · 곧 시작' : playing ? ' · 재생 중' : '');
    }
    if (r.state === 'joining') return '방 ' + r.code + '에 들어가는 중…';
    if (r.state === 'lost') return '리더와 끊김' + (playing ? ' · 곡은 끝까지 나옵니다' : '');
    if (!e.ready()) return '방 ' + r.code + ' · 준비를 눌러 주세요';
    if (!e.buf) return '방 ' + r.code + ' · 음원을 불러오는 중…';
    if (soon()) return '곧 시작';
    if (playing) return '방 ' + r.code + ' · 재생 중';
    return '준비됨 · 리더를 기다리는 중';
  }
  function roomDiag() {   // what this phone measured and used, for checking on real phones
    const r = S.room, e = S.eng; const out = [];
    if (r.role !== 'leader' && r.rtt != null) out.push('왕복 ' + r.rtt.toFixed(0) + 'ms(핑 ' + r.samples + ')');
    if (e.running()) {   // the delay used, and the one the browser states (to compare on real phones)
      const m = e.map(); out.push('출력 ' + m.lat.toFixed(0) + 'ms(' + (m.how === 'ot' ? 'OT' : 'CT') + ') · 밝힌 ' + ((e.ctx.outputLatency || 0) * 1000).toFixed(0) + 'ms');
    }
    if (e.fixes) out.push('다시 맞춤 ' + e.fixes + '번');
    return out.join(' · ');
  }
  function render() {   // every together element from the state; alone, the controls are as the solo page leaves them
    const r = S.room, lead = !!r && r.role === 'leader', member = !!r && !lead;
    roomShown = roomLine() + '|' + soon() + '|' + $('#player').hidden + '|' + (r ? roomDiag() : '');
    const inRoom = !!r && r.state !== 'failed';
    $('#tgIdle').hidden = inRoom || !$('#tgForm').hidden;
    $('#tgForm').hidden = inRoom || $('#tgForm').hidden;
    $('#tgRoom').hidden = !inRoom;
    $('#tgText').textContent = roomLine();
    $('#roomBar').hidden = !inRoom;
    $('#roomText').textContent = roomLine();
    $('#roomReady').hidden = !inRoom || S.eng.ready();   // the leader's too: after a call its phone needs a tap again
    $('#roomHint').textContent = !S.eng.ready() ? '준비를 누르면 소리가 켜집니다. 아이폰은 무음 모드를 꺼 주세요.' : '재생과 시작 마디는 리더가 정합니다.';
    $('#roomHint').hidden = !inRoom || (lead && S.eng.ready());
    $('#roomDiag').textContent = inRoom ? roomDiag() : '';
    $('#roomDiag').hidden = !$('#roomDiag').textContent;
    $('#soon').hidden = !soon() || $('#player').hidden;
    for (const id of ['#toStart', '#prevBar', '#nextBar', '#seek']) $(id).disabled = member;
    for (const id of ['#loop', '#speed']) $(id).disabled = !!r;   // together: speed 1.0, no loop
    $('#speed').textContent = '속도 ' + (r ? 1 : S.speed).toFixed(1) + '×';
    if (r) {
      $('#play').disabled = member;
      $('#play').classList.toggle('is-playing', !!r.plan);
      $('#play').setAttribute('aria-label', member ? '재생(리더만)' : r.plan ? '모두 정지' : '모두 재생');
      updateLoopInfo();
    }
  }
  $('#tgOpen').addEventListener('click', () => { S.eng.wake(); enterRoom('leader'); });   // the tap lets the leader's phone sound
  $('#tgJoin').addEventListener('click', () => { $('#tgForm').hidden = false; $('#tgMsg').hidden = true; render(); $('#tgCode').focus(); });
  $('#tgCancel').addEventListener('click', () => { $('#tgForm').hidden = true; $('#tgMsg').hidden = true; render(); });
  $('#tgForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('#tgCode').value.replace(/\D/g, '');
    if (code.length !== 4) { const m = $('#tgMsg'); m.textContent = '방 코드는 숫자 4자리입니다.'; m.hidden = false; return; }
    $('#tgForm').hidden = true; enterRoom('member', code);   // the sound waits for the ready tap in the player
  });
  $('#tgLeave').addEventListener('click', leaveRoom);
  $('#roomLeave').addEventListener('click', leaveRoom);
  $('#roomReady').addEventListener('click', async () => { await S.eng.wake(); joinPlan(); });
  window.pureTogetherOut = () => (S.eng.ctx ? { ctx: S.eng.ctx, out: S.eng.out } : null);   // read only: the browser test hears the sound here

  boot().then(() => requestAnimationFrame(frame));
})();
