/*
 * "Plan a walk" (templates/walk.html, walk_planner.py).
 *
 * The reader types or speaks a request ("3 highly rated coffee shops near
 * me"). We ask for their location once (only used for that search, never
 * stored), send the request to /api/walk-plan, and show the walk on the
 * directory app's map (/embed/route-map) in its walking-route mode:
 * numbered pins, the street path, Start walk. The stops, with a short line
 * on why each one fits, are in the list sheet, with Save route, Google Maps
 * and Share. Follow-ups ("make it 5 stops", "swap the second one") change
 * the current walk.
 *
 * Voice: a short recording (MediaRecorder) goes to /api/walk-plan/voice,
 * which turns it into text; the text lands in the box and is sent.
 *
 * Talking to the map uses the same messages as travel route stories
 * (static/js/map-story.js): mansfield:route -> mansfield:route-ready,
 * mansfield:route-view, mansfield:route-walk, mansfield:read-about.
 *
 * Before there's a walk the reader sees an explore map (/embed/explore) they
 * can move around. The map tells us what's on screen (mansfield:view), so
 * "food in this area" searches there; "Draw area" lets them draw a circle
 * (mansfield:draw-circle -> mansfield:circle) and the next walk stays inside
 * it. "New walk" clears the route and goes back to the explore map.
 */
(function () {
  'use strict';

  var root = document.getElementById('walkplan');
  if (!root) return;
  var READER = window.READER || { signedIn: false, csrf: '' };
  var directory = root.getAttribute('data-directory') || '';
  var origin = '';
  try { origin = new URL(directory).origin; } catch (e) {}

  var frame = document.getElementById('walkplan-map');
  var intro = document.getElementById('walkplan-intro');
  var form = document.getElementById('walkplan-ask');
  var input = document.getElementById('walkplan-input');
  var goBtn = document.getElementById('walkplan-go');
  var micBtn = document.getElementById('walkplan-mic');
  var listBtn = document.getElementById('walkplan-list');
  var msg = document.getElementById('walkplan-msg');
  var msgText = msg.querySelector('.walkplan__msg-text');
  var msgStops = msg.querySelector('.walkplan__msg-stops');
  var msgSave = document.getElementById('walkplan-msg-save');
  var msgShare = document.getElementById('walkplan-msg-share');
  var msgPost = document.getElementById('walkplan-msg-post');   // "Post to feed" after a finished walk (community.js)
  var sheet = document.getElementById('wsheet');
  var sheetTitle = document.getElementById('wsheet-title');
  var sheetSub = document.getElementById('wsheet-sub');
  var sheetList = document.getElementById('wsheet-list');
  var saveBtn = document.getElementById('wsheet-save');
  var mapsLink = document.getElementById('wsheet-maps');
  var shareBtn = document.getElementById('wsheet-share');
  var editBtn = document.getElementById('wsheet-edit');
  var editBar = document.getElementById('wsheet-edit-actions');
  var mainBar = sheet ? sheet.querySelector('.wsheet__actions:not(.wsheet__actions--edit)') : null;
  var drawBtn = document.getElementById('walkplan-draw');
  var clearBtn = document.getElementById('walkplan-clear');
  // With a walk on the map, Draw area tucks behind one "more" button (a small pop-out).
  var moreBtn = document.getElementById('walkplan-more');
  function setTools(open) {
    root.classList.toggle('tools-open', !!open);
    if (moreBtn) moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (moreBtn) {
    // The pull bar: tap it, or pull it out (and push it back) sideways; the drawer follows the finger.
    var dock = moreBtn.parentNode, pullX = null, pullW = 0, pulled = false, pullStart = 0;
    moreBtn.addEventListener('pointerdown', function (e) {
      pullX = e.clientX; pulled = false;
      pullW = dock.getBoundingClientRect().width - moreBtn.getBoundingClientRect().width;
      pullStart = root.classList.contains('tools-open') ? 0 : -pullW;
      try { moreBtn.setPointerCapture(e.pointerId); } catch (err) {}
    });
    moreBtn.addEventListener('pointermove', function (e) {
      if (pullX === null) return;
      var dx = e.clientX - pullX;
      if (!pulled && Math.abs(dx) < 6) return;
      pulled = true;
      dock.classList.add('is-dragging');
      if (!root.classList.contains('tools-open')) root.classList.add('tools-open');   // show the buttons while pulling
      dock.style.transform = 'translateX(' + Math.max(-pullW, Math.min(0, pullStart + dx)) + 'px)';
    });
    function pullEnd(e) {
      if (pullX === null) return;
      var dx = e.clientX - pullX;
      pullX = null;
      dock.classList.remove('is-dragging');
      dock.style.transform = '';
      if (pulled) setTools(pullStart + dx > -pullW / 2);   // past halfway: it opens, otherwise it tucks back
    }
    moreBtn.addEventListener('pointerup', pullEnd);
    moreBtn.addEventListener('pointercancel', pullEnd);
    moreBtn.addEventListener('click', function () {
      if (pulled) { pulled = false; return; }               // that was a pull, not a tap
      setTools(!root.classList.contains('tools-open'));
    });
    document.addEventListener('click', function (e) {
      if (!root.classList.contains('tools-open') || e.target.closest('#walkplan-more')) return;
      if (e.target.closest('#walkplan-draw')) return;                 // drawing: it closes once the area is drawn
      if (e.target.closest('#walkplan-me')) { setTimeout(function () { setTools(false); }, 0); return; }   // after the tap does its job
      setTools(false);                                                 // a tap anywhere else on the page
    }, true);
  }
  var areaChip = document.getElementById('walkplan-area');
  var areaText = areaChip.querySelector('.walkplan__area-text');

  var plan = null;          // the walk on screen: {query, title, intro, note, stops, key, map, open}
  var legs = null, durations = null;
  var busy = false;
  var here = null;          // {lat, lng} from this visit, or false if refused
  var saved = false;
  var view = null;          // what the map shows: {center: [lng, lat], radius, zoom}
  var circle = null;        // the area the reader drew: {center: [lng, lat], radius, polygon: [[lng, lat], ...]}
  // A hotel's guest guide (/h/<slug>, hotels.py): the map starts at the hotel, links stay on the hotel's
  // address, and guests can plan walks without an account (saving and sharing still need one).
  var HOTEL = window.HOTEL || null;
  var GUEST = window.GUEST || null;   // a guest account (guests.py): {left, allowed} free walk plans
  var HOME = HOTEL ? HOTEL.home : '/walk';
  function homePath(path) { return String(path || '').replace(/^\/walk(?=[?#]|$)/, HOME); }
  var START = HOTEL ? { center: [Number(HOTEL.lng), Number(HOTEL.lat)], zoom: 15 }
                    : { center: [16.3713, 48.2082], zoom: 12.6 };   // Vienna, until the reader moves the map

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  // ── Messages from the assistant ───────────────────────────────────────
  var msgTimer = null;
  function say(text, withStops, stay) {
    msgText.textContent = text;
    if (msgPost) msgPost.hidden = true;
    msgStops.hidden = !withStops;
    if (msgSave) msgSave.hidden = msgShare.hidden = !(withStops && plan);   // a fresh walk: Save and Share right here
    msg.hidden = false;
    msg.classList.toggle('is-busy', false);
    clearTimeout(msgTimer);
    if (!stay) msgTimer = setTimeout(function () { msg.hidden = true; }, 12000);
  }
  function thinking(text) {
    msgText.textContent = text;
    msgStops.hidden = true;
    if (msgSave) msgSave.hidden = msgShare.hidden = true;
    msg.hidden = false;
    msg.classList.add('is-busy');
    clearTimeout(msgTimer);
  }
  msg.querySelector('.walkplan__msg-close').addEventListener('click', function () { msg.hidden = true; });
  msgStops.addEventListener('click', function () { msg.hidden = true; openSheet(); });
  if (msgSave) {
    msgSave.addEventListener('click', function () { saveBtn.click(); });
    msgShare.addEventListener('click', function () { shareBtn.click(); });
  }
  if (msgPost) msgPost.addEventListener('click', function () { postToFeed(plan, 'walk'); });

  // ── Community feed: post a walk for other walkers in the city (static/js/community.js) ──
  function postToFeed(walk, source) {
    if (!walk || !window.MansfieldCommunity) return;
    var stops = (walk.stops || []).filter(function (x) { return x && x.slug; })
      .map(function (x, i) { return { slug: x.slug, name: x.name || ('Stop ' + (i + 1)) }; });
    if (stops.length < 2) return;
    window.MansfieldCommunity.compose({ title: walk.title || '', stops: stops, source: source,
      onPosted: function () { msg.hidden = true; } });
  }
  // A walk that ended with every stop reached (or at least 2 of them) goes on the walker's
  // profile for their friends to see (profiles.py). Once per walk on screen.
  function logWalk(finished, reached) {
    if (!READER.signedIn || !plan || !plan.stops || plan.stops.length < 2 || plan.navigate) return;
    if (!(finished || reached >= 2) || plan.logged === (finished ? 2 : 1) || plan.logged === 2) return;
    plan.logged = finished ? 2 : 1;
    fetch('/api/walk-history', { method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
      body: JSON.stringify({ title: plan.title || plan.query || 'A walk', walk: plan.key || '', finished: finished, reached: reached,
                             stops: plan.stops.map(function (x) { return { slug: x.slug, name: x.name }; }) }) }).catch(function () {});
  }
  function offerPost() {
    if (!plan || !plan.stops || plan.stops.length < 2 || !window.MansfieldCommunity) return;
    say('You made it: all ' + plan.stops.length + ' stops! Share this walk with walkers in ' + (window.FEED_CITY || 'your city') + '?', false, true);
    if (msgPost) msgPost.hidden = false;
  }

  // ── Location (asked once per visit, only when planning) ──────────────
  function getLocation() {
    return new Promise(function (resolve) {
      if (here !== null) return resolve(here || null);
      if (!('geolocation' in navigator)) { here = false; return resolve(null); }
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(null); } }, 9000);
      navigator.geolocation.getCurrentPosition(function (pos) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        here = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        wantMe();
        resolve(here);
      }, function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        here = false;
        resolve(null);
      }, { enableHighAccuracy: false, maximumAge: 120000, timeout: 8000 });
    });
  }

  // ── Your dot on the map ───────────────────────────────────────────────
  // While the walk page is on screen the page follows the reader's location and hands
  // it to the map, which draws a blue "you are here" dot. The map itself never asks.
  var meWatch = null, meLast = null, meWanted = false;
  function sendMe() { if (meLast) post(meLast); }
  // When the walk page opens, the map starts where you are: once, on the first location fix -- unless a
  // walk or a drawn area is showing, or you've already moved the map yourself.
  var meCentered = false, movedByHand = false, mapLoaded = false;
  function centerOnMe() {
    // mapLoaded: the map page has finished loading (a message sent before that is lost).
    if (HOTEL || window.SHARED_LIST || meCentered || !meLast || !mapLoaded || plan || circle || movedByHand || !root.classList.contains('is-exploring')) return;   // a hotel guide stays at the hotel
    meCentered = true;
    var at = { type: 'mansfield:center', lng: meLast.lng, lat: meLast.lat };
    post(at);
    setTimeout(function () { if (!movedByHand && !plan && !circle) post(at); }, 900);   // once more, in case the map was still starting
  }
  function stopMe() {
    if (meWatch !== null && 'geolocation' in navigator) navigator.geolocation.clearWatch(meWatch);
    meWatch = null;
    compassOff();
  }

  // Which way you're facing, for the arrow: the phone's compass when it has one (iPhone asks once,
  // on your first tap on the page), otherwise the direction you're moving in.
  var gpsHeading = null, compass = null, compassAt = 0, compassSent = 0, compassOn = false, compassAsked = false, compassWaiting = false;
  function heading() { return compass !== null && Date.now() - compassAt < 3000 ? compass : gpsHeading; }
  function screenAngle() {
    var a = (screen.orientation && typeof screen.orientation.angle === 'number') ? screen.orientation.angle : (window.orientation || 0);
    return Number(a) || 0;
  }
  function onCompass(e) {
    var h = null;
    if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading;   // iPhone
    else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;                                         // Android
    if (h === null) return;
    h = ((h + screenAngle()) % 360 + 360) % 360;
    var now = Date.now(), moved = compass === null ? 999 : Math.abs(((h - compass + 540) % 360) - 180);
    compass = h; compassAt = now;
    if (meLast && moved >= 4 && now - compassSent >= 120) {   // small turns and fast repeats aren't worth a message
      compassSent = now;
      meLast.heading = Math.round(h);
      sendMe();
    }
  }
  function compassEvent() { return 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation'; }
  function compassOnNow() {
    if (compassOn || document.hidden || !meWanted) return;
    compassOn = true;
    window.addEventListener(compassEvent(), onCompass);
    post({ type: 'mansfield:compass', on: true });   // so the map doesn't ask as well
  }
  function compassOff() {
    if (!compassOn) return;
    compassOn = false;
    window.removeEventListener(compassEvent(), onCompass);
    compass = null;
  }
  function startCompass() {
    if (!('DeviceOrientationEvent' in window)) return;
    if (typeof DeviceOrientationEvent.requestPermission !== 'function') return compassOnNow();   // Android: no question needed
    // iPhone only lets a page ask inside a tap, so ask on the first tap (not while typing).
    if (compassAsked) return compassOnNow();
    if (compassWaiting) return;
    compassWaiting = true;
    function ask(e) {
      if (e && e.target && e.target.closest && e.target.closest('input, textarea, [contenteditable]')) return;
      document.removeEventListener('touchend', ask, true);
      document.removeEventListener('click', ask, true);
      if (compassAsked) return;   // (also set when the map asked on its own first tap)
      compassAsked = true;
      DeviceOrientationEvent.requestPermission().then(function (r) {
        if (r === 'granted') compassOnNow(); else compassAsked = 'no';
      }).catch(function () { compassAsked = 'no'; });
    }
    document.addEventListener('touchend', ask, true);
    document.addEventListener('click', ask, true);
  }
  function startMe() {
    if (meWatch !== null || !meWanted || !('geolocation' in navigator) || document.hidden) return;
    meWatch = navigator.geolocation.watchPosition(function (pos) {
      var c = pos.coords;
      var moving = c.speed !== null && !isNaN(c.speed) && c.speed > 0.5;
      gpsHeading = moving && c.heading !== null && !isNaN(c.heading) ? c.heading : (compass === null ? null : gpsHeading);
      var hd = heading();
      meLast = { type: 'mansfield:me', lat: c.latitude, lng: c.longitude, acc: c.accuracy,
                 heading: hd === null ? null : Math.round(hd) };
      var firstFix = !here;
      here = { lat: c.latitude, lng: c.longitude };
      if (firstFix && typeof queuePicks === 'function') queuePicks();
      sendMe();
      centerOnMe();
    }, function (err) {
      if (err && err.code === 1) { meWanted = false; stopMe(); meLast = null; post({ type: 'mansfield:me', off: true }); }
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
    if (compassAsked !== 'no') startCompass();
  }
  function wantMe() { meWanted = true; startMe(); }
  document.addEventListener('visibilitychange', function () { if (document.hidden) stopMe(); else startMe(); });
  window.addEventListener('mansfield:located', wantMe);
  // The dot is always on: follow the reader from the moment the map opens (the phone asks
  // once; if they say no, nothing more happens). The location stays on the phone.
  wantMe();
  try {
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(function (st) {
        st.onchange = function () {
          if (st.state === 'granted') wantMe();
          else if (st.state === 'denied') { meWanted = false; stopMe(); meLast = null; post({ type: 'mansfield:me', off: true }); }
        };
      }).catch(function () {});
    }
  } catch (e) {}

  function needsSignIn(btn) {
    if (READER.signedIn) return false;
    if (HOTEL && btn !== saveBtn) return false;   // hotel guests can plan and speak walks without an account
    if (GUEST && btn !== saveBtn) {   // guest accounts: free plans until they run out
      if (GUEST.left > 0) return false;
      guestOut();
      return true;
    }
    if (window.MansfieldSignIn) window.MansfieldSignIn(btn, { title: 'Sign in to plan a walk', sub: 'Planning walks with AI is for readers with an account.' });
    else location.href = '/account/login?next=/walk';
    return true;
  }

  // ── Guest accounts: "N free walks left" after each plan, and the sign-up card when they're used up ──
  function signupUrl(why) { return '/account/signup?next=' + encodeURIComponent(location.pathname + location.search) + (why ? '&guest=' + why : ''); }
  var guestToastTimer = null;
  function guestNote(left) {
    var old = document.querySelector('.walkplan__gnote');
    if (old) old.remove();
    clearTimeout(guestToastTimer);
    var n = document.createElement('div');
    n.className = 'walkplan__gnote';
    n.setAttribute('role', 'status');
    var words = left > 0 ? (left === 1 ? '1 free walk left as a guest' : left + ' free walks left as a guest')
                         : 'That was your last free walk';
    n.innerHTML = '<span></span><a></a>';
    n.querySelector('span').textContent = words;
    var a = n.querySelector('a');
    a.textContent = 'Create account';
    a.href = signupUrl(left > 0 ? '' : 'out');
    document.body.appendChild(n);
    requestAnimationFrame(function () { n.classList.add('is-in'); });
    guestToastTimer = setTimeout(function () { n.classList.remove('is-in'); setTimeout(function () { n.remove(); }, 300); }, 6000);
  }
  function guestOut() {
    if (document.querySelector('.walkplan__gout')) return;
    var allowed = (GUEST && GUEST.allowed) || 4;
    var wrap = document.createElement('div');
    wrap.className = 'walkplan__gout';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-label', 'Create a free account');
    wrap.innerHTML = '<div class="walkplan__gout-card">' +
      '<p class="walkplan__gout-k">Guest walks used</p>' +
      '<h2 class="walkplan__gout-h">You’ve planned your ' + allowed + ' free walks</h2>' +
      '<p class="walkplan__gout-s">Create a free account to keep planning, and to save walks, rate places and plan with friends.</p>' +
      '<a class="walkplan__gout-yes" href="' + signupUrl('out') + '">Create free account</a>' +
      '<a class="walkplan__gout-in" href="/account/login?next=' + encodeURIComponent(location.pathname + location.search) + '">I have an account</a>' +
      '<button type="button" class="walkplan__gout-no">Keep browsing</button></div>';
    document.body.appendChild(wrap);
    requestAnimationFrame(function () { wrap.classList.add('is-in'); });
    function close() { wrap.classList.remove('is-in'); setTimeout(function () { wrap.remove(); }, 250); }
    wrap.querySelector('.walkplan__gout-no').addEventListener('click', close);
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close(); });
  }

  // ── Asking ────────────────────────────────────────────────────────────
  function ask(query) {
    query = (query || '').replace(/\s+/g, ' ').trim();
    if (busy || query.length < 3) return;
    if (SHARED_LIST) { if (SHARED_LIST.ask) plazaAsk(query); return; }   // a plaza: Ask picks from its places (no walk, no account)
    if (needsSignIn(goBtn)) return;
    busy = true;
    setDrawer(false);
    form.classList.add('is-busy');
    input.blur();
    thinking('Planning your walk…');
    getLocation().then(function (where) {
      var body = { query: query };
      if (where) { body.lat = where.lat; body.lng = where.lng; }
      if (view) body.view = { lng: view.center[0], lat: view.center[1], radius: view.radius };
      if (circle) {
        body.circle = { lng: circle.center[0], lat: circle.center[1], radius: circle.radius };
        if (circle.polygon) body.polygon = circle.polygon.map(function (p) { return [+p[0].toFixed(6), +p[1].toFixed(6)]; });
      }
      if (plan) body.previous = { query: plan.query, stops: plan.stops.map(function (s) {
        return { slug: s.slug, name: s.name, category: s.category, group: s.group, lat: s.lat, lng: s.lng, address: s.address };
      }) };
      return fetch('/api/walk-plan', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
        body: JSON.stringify(body)
      }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, d: d }; }); });
    }).then(function (res) {
      busy = false;
      form.classList.remove('is-busy');
      var d = res.d || {};
      if (d.error === 'guest_out') { msg.hidden = true; if (GUEST) GUEST.left = 0; guestOut(); return; }
      if (res.status === 401 || d.error === 'sign_in') { msg.hidden = true; READER.signedIn = false; needsSignIn(goBtn); return; }
      if (!d.ok) { say(d.error || 'Something went wrong. Please try again.', false, true); return; }
      if (d.clarify) { say(d.clarify, false, true); input.focus(); return; }
      input.value = '';
      showPlan(d);
      if (GUEST && typeof d.guest_left === 'number') { GUEST.left = d.guest_left; guestNote(d.guest_left); }
    }).catch(function () {
      busy = false;
      form.classList.remove('is-busy');
      say('Couldn’t reach the server. Check your connection and try again.', false, true);
    });
  }

  form.addEventListener('submit', function (e) { e.preventDefault(); ask(input.value); });
  // Typing: the walk-idea cards step aside (CSS .is-typing)
  input.addEventListener('focus', function () { root.classList.add('is-typing'); });
  input.addEventListener('blur', function () { setTimeout(function () { if (document.activeElement !== input) root.classList.remove('is-typing'); }, 150); });

  // ── Walk ideas: one card at a time above the ask bar (/api/walk-ideas) ──
  // Swipe for the next; a tap plans that walk where the map is. Reloaded when the map moves well away.
  var sugg = document.getElementById('walkplan-sugg'), suggTrack = document.getElementById('walkplan-sugg-track');
  var suggDots = document.getElementById('walkplan-sugg-dots'), suggAt = null, suggSeq = 0, suggTimer = null;
  var SUGG_ART = {
    coffee: ['#2f5e3a', '#e7f1dd', '<path d="M5 9h11v5a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5z"/><path d="M16 10h1.5a2.5 2.5 0 0 1 0 5H16"/><path d="M8 3.5c0 1 1 1.2 1 2.2M11.5 3.5c0 1 1 1.2 1 2.2"/>'],
    sweet: ['#a4503f', '#f6e3de', '<path d="M4 20h16M5 20v-7h14v7"/><path d="M5 15c2 1.3 3.5 1.3 5 0 1.5 1.3 3 1.3 4.5 0 1.5 1.3 3 1.3 4.5 0"/><path d="M12 13V9M12 6.5c.8-.8.8-1.8 0-2.5-.8.7-.8 1.7 0 2.5z"/>'],
    food: ['#3d6b4a', '#e9efe1', '<path d="M7 3v8M5 3v4a2 2 0 0 0 4 0V3M7 11v10"/><path d="M17 21V3c-2 1.5-3 4-3 7h3"/>'],
    sights: ['#3d5a7a', '#e2e9f1', '<path d="M3 20h18M5 20v-8M9.5 20v-8M14.5 20v-8M19 20v-8M3 10l9-6 9 6z"/>'],
    beer: ['#8a6a3c', '#f4e9d8', '<path d="M6 7h9v11a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z"/><path d="M15 10h2a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-2"/><path d="M6 7a2.5 2.5 0 0 1 2-3 3 3 0 0 1 5 0 2.5 2.5 0 0 1 2 3"/><path d="M9 11v6M12 11v6"/>'],
    wine: ['#6e3550', '#f1e1e8', '<path d="M8 3h8v5a4 4 0 0 1-8 0z"/><path d="M12 12v8M8.5 20h7"/>']
  };
  function suggEl(tag, cls, text) { var n = document.createElement(tag); n.className = cls; if (text != null) n.textContent = text; return n; }
  function paintSugg(ideas) {
    suggTrack.innerHTML = ''; suggDots.innerHTML = '';
    ideas.forEach(function (idea, i) {
      var art = SUGG_ART[idea.key] || SUGG_ART.coffee;
      var slide = suggEl('div', 'wsug__slide');
      var card = suggEl('button', 'wsug__card'); card.type = 'button';
      card.setAttribute('aria-label', idea.title + '. ' + idea.meta + '. Plan this walk');
      var pic = suggEl('span', 'wsug__art'); pic.style.background = art[1]; pic.style.color = art[0];
      pic.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + art[2] + '</svg><span class="wsug__route"><i>1</i><b></b><i>2</i><b></b><i>3</i></span>';
      var body = suggEl('span', 'wsug__body');
      body.appendChild(suggEl('span', 'wsug__kick', 'Walk near you' + (ideas.length > 1 ? ' · ' + (i + 1) + ' of ' + ideas.length : '')));
      body.appendChild(suggEl('span', 'wsug__title', idea.title));
      body.appendChild(suggEl('span', 'wsug__meta', idea.meta));
      body.appendChild(suggEl('span', 'wsug__line', idea.line));
      var go = suggEl('span', 'wsug__go'); go.style.background = art[0];
      go.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>';
      body.appendChild(go);
      card.appendChild(pic); card.appendChild(body);
      card.addEventListener('click', function () { hideCoach(); previewIdea(idea, card); });
      slide.appendChild(card); suggTrack.appendChild(slide);
      suggDots.appendChild(suggEl('span', i === 0 ? 'is-on' : ''));
    });
    suggTrack.scrollLeft = 0;
    sugg.hidden = !ideas.length;
  }
  suggTrack.addEventListener('scroll', function () {
    var i = Math.round(suggTrack.scrollLeft / Math.max(1, suggTrack.clientWidth));
    Array.prototype.forEach.call(suggDots.children, function (d, k) { d.classList.toggle('is-on', k === i); });
  }, { passive: true });
  function loadSugg() {
    if (window.SHARED_LIST) return;   // a shared list: no walk ideas
    var c = view ? view.center : (meLast ? [meLast.lng, meLast.lat] : START.center);
    if (!c) return;
    if (suggAt && Math.abs(suggAt[0] - c[0]) < 0.008 && Math.abs(suggAt[1] - c[1]) < 0.006) return;   // about 600 m: same cards
    suggAt = c;
    var mine = ++suggSeq;
    fetch('/api/walk-ideas?' + new URLSearchParams({ lat: c[1].toFixed(4), lng: c[0].toFixed(4), hour: new Date().getHours() }),
          { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (mine === suggSeq) paintSugg((d && d.ideas) || []); })
      .catch(function () {});
  }
  // A tap on a walk card: preview the walk first (the walk pop-up: map, stops, time), then "Map this walk"
  // puts it on the map. If no preview can be made here, the planner makes the walk instead.
  function previewIdea(idea, card) {
    var c = suggAt || (view ? view.center : START.center);
    if (!window.MansfieldWalkSheet || !c) { ask(idea.query); return; }
    card.classList.add('is-loading');
    fetch('/api/walk-ideas/' + encodeURIComponent(idea.key) + '?' + new URLSearchParams({ lat: c[1].toFixed(5), lng: c[0].toFixed(5) }),
          { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        card.classList.remove('is-loading');
        if (!d || !d.ok || !d.walk) { ask(idea.query); return; }
        var w = d.walk;
        window.MansfieldWalkSheet.open(w, { onMap: function () {
          showLinked(new URLSearchParams({ s: w.s, t: w.title }));
          say(w.title + ' · ' + w.stops.length + ' stops. Tap Start when you’re ready.', true);
        } });
      })
      .catch(function () { card.classList.remove('is-loading'); ask(idea.query); });
  }
  function queueSugg() { clearTimeout(suggTimer); suggTimer = setTimeout(loadSugg, 900); }

  // ── The half card (LocalLane's first page) ─────────────────────────────
  // The search bar on top, Draw an area and the kind chips under it, then places picked for this person within
  // a two-mile walk (/api/nearby-picks: real directory listings; the AI only chooses and explains), then walk ideas.
  // data-state: peek (just the search bar) · half · full. Drag or tap the handle to change it.
  var lsheet = document.getElementById('lsheet'), lsList = document.getElementById('lsheet-list'),
      lsTitle = document.getElementById('lsheet-title'), lsSub = document.getElementById('lsheet-sub'),
      lsAll = document.getElementById('lsheet-all'), lsGrab = document.getElementById('lsheet-grab'),
      lsChips = document.getElementById('lsheet-chips');
  var picks = null, picksKey = '', picksSeq = 0, picksTimer = null, pickKind = 'all', pickAll = false;
  // The Saved pill: your saved places in the city the map is over (/api/my-places), on the card and as pins,
  // with Share (a short link that opens them on the map with the list).
  var saved = null, savedSeq = 0, savedFitNext = false, pickFitYou = true;
  var lsShare = document.getElementById('lsheet-share');
  // A shared list (/l/<code>, walk_planner.list_shared): someone's saved places as pins with the list card and the
  // kind pills; no picks, no walk ideas, the map doesn't move to you.
  var SHARED_LIST = window.SHARED_LIST && Array.isArray(window.SHARED_LIST.places) ? window.SHARED_LIST : null;
  var PICK_KINDS = { all: 'For you', food: 'Food', coffee: 'Coffee', drinks: 'Drinks', sights: 'Sights', shops: 'Shops' };
  var PICK_ART = { coffee: 'coffee', food: 'food', drinks: 'wine', sights: 'sights', shops: 'sweet', other: 'food' };
  function sheetState() { return lsheet ? lsheet.getAttribute('data-state') : ''; }
  function setSheet(state) {
    if (!lsheet || sheetState() === state) return;
    lsheet.setAttribute('data-state', state);
    root.classList.toggle('sheet-full', state === 'full');
    lsGrab.setAttribute('aria-expanded', state === 'peek' ? 'false' : 'true');
    if (state !== 'peek') loadPicks();
  }
  function sheetHeight() { if (lsheet) root.style.setProperty('--lsheet-h', Math.round(lsheet.getBoundingClientRect().height) + 'px'); }
  // Where to look: a drawn area wins; then where you are (until you move the map yourself); then the middle of the map.
  function picksPlace() {
    if (circle) return { c: circle.center, r: Math.max(150, Math.min(2500, circle.radius)), where: 'area' };
    if (meLast && !movedByHand) return { c: [meLast.lng, meLast.lat], where: 'me' };
    var c = view ? view.center : (meLast ? [meLast.lng, meLast.lat] : START.center);
    return c ? { c: c, where: 'map' } : null;
  }
  function loadPicks(force) {
    if (!lsheet || plan || SHARED_LIST) return;
    var at = picksPlace();
    if (!at) return;
    // about 200 m: the same answer (the server keeps it for half an hour, so no new AI call either)
    var key = (Math.round(at.c[0] * 500) / 500) + ',' + (Math.round(at.c[1] * 500) / 500) + ',' + (at.r || '') + ',' + new Date().getHours();
    if (!force && key === picksKey) return;
    picksKey = key;
    var mine = ++picksSeq;
    if (!picks) paintPicksLoading();
    var q = { lat: at.c[1].toFixed(5), lng: at.c[0].toFixed(5), hour: new Date().getHours() };
    if (at.r) q.radius = Math.round(at.r);
    fetch('/api/nearby-picks?' + new URLSearchParams(q), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (mine !== picksSeq) return;
        picks = d && d.ok ? d : { picks: [], more: [], error: true };
        picks.where = at.where;
        pickFitNext = at.where === 'me' && !movedByHand;
        paintPicks();
      })
      .catch(function () { if (mine === picksSeq) { picks = { picks: [], more: [], error: true, where: at.where }; paintPicks(); } });
  }
  function queuePicks() { clearTimeout(picksTimer); picksTimer = setTimeout(loadPicks, 900); }
  // The places go on the map (mansfield:picks), so you can see where they are, from you outwards: the ones
  // the card lists as big pins, everything else nearby (the 2 miles) as small dots you can also tap.
  // Not while a walk is on the map; the map frame gets them again whenever it loads.
  var pickPins = [], pickFitNext = false;
  function sendPickPins(list, all) {
    if (list) {
      var big = {};
      list.forEach(function (p) { if (p && p.slug) big[p.slug] = true; });
      var rest = (all || []).filter(function (p) { return p && p.slug && !big[p.slug]; });
      pickPins = list.concat(rest).filter(function (p) { return p && p.slug && isFinite(p.lat) && isFinite(p.lng); })
        .map(function (p) { return { listing: p.slug, name: p.name || '', category: p.category || '', lat: p.lat, lng: p.lng, small: !big[p.slug],
                                     color: p.tag && p.tag.color || '' }; });
    }
    var off = plan || root.classList.contains('has-walk');
    post({ type: 'mansfield:picks', picks: off ? [] : pickPins, fit: !off && pickFitNext && sheetState() !== 'full', you: pickFitYou });
    pickFitNext = false; pickFitYou = true;
  }
  function paintPicksLoading() {
    if (!lsList) return;
    lsList.innerHTML = '';
    for (var i = 0; i < 3; i++) { var s = el('li', 'lsheet__skel'); s.appendChild(el('i', '')); s.appendChild(el('b', '')); lsList.appendChild(s); }
  }
  function pickRow(p) {
    var li = el('li', 'lsheet__item');
    var open = el('button', 'lsheet__open'); open.type = 'button';
    var thumb = el('span', 'lsheet__thumb');
    thumb.setAttribute('data-kind', p.kind || 'other');
    thumb.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + (SUGG_ART[PICK_ART[p.kind] || 'food'] || SUGG_ART.food)[2] + '</svg>';
    if (p.photo) {
      var img = document.createElement('img');
      img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
      img.addEventListener('load', function () { thumb.classList.add('has-photo'); });
      img.addEventListener('error', function () { img.remove(); });
      img.src = p.photo;
      thumb.appendChild(img);
    }
    var text = el('span', 'lsheet__text');
    var name = el('span', 'lsheet__name');
    if (p.favourite) name.appendChild(el('span', 'lsheet__fav', 'Local favorite'));
    name.appendChild(document.createTextNode(p.name));
    var meta = el('span', 'lsheet__meta');
    if (p.tag && /^#[0-9a-fA-F]{6}$/.test(p.tag.color || '')) {   // the same colour as its pin on the map
      var dot = el('i', 'lsheet__tag');
      dot.style.background = p.tag.color;
      dot.title = p.tag.label || '';
      meta.appendChild(dot);
    }
    var bits = [];
    if (p.category) bits.push(p.category.charAt(0).toUpperCase() + p.category.slice(1));
    if (p.walk) bits.push(p.walk + ' min walk');
    meta.appendChild(document.createTextNode(bits.join(' · ')));
    if (p.rating) { meta.appendChild(document.createTextNode(' · ')); meta.appendChild(el('b', '', '★ ' + Number(p.rating).toFixed(1))); }
    text.appendChild(name); text.appendChild(meta);
    if (p.why) text.appendChild(el('span', 'lsheet__why', p.why));
    open.appendChild(thumb); open.appendChild(text);
    open.setAttribute('aria-label', p.name + '. ' + bits.join(', ') + (p.why ? '. ' + p.why : ''));
    open.addEventListener('click', function () {   // the place's own card on the map, like tapping its pin
      hideCoach();
      if (!p.slug) { if (p.directions) window.open(p.directions, '_blank', 'noopener'); return; }   // a saved place that isn't a listing
      post({ type: 'mansfield:show-listing', listing: p.slug, name: p.name || '', category: p.category || '',
             lat: p.lat, lng: p.lng, back: 'Back to the map' });
    });
    li.appendChild(open);
    if (p.slug) li.appendChild(stopSaveButton({ slug: p.slug }));
    return li;
  }
  function paintChips(counts) {
    Array.prototype.forEach.call(lsChips.querySelectorAll('.lsheet__chip'), function (c) {
      var k = c.getAttribute('data-kind');
      if (counts) c.hidden = k !== 'all' && k !== 'saved' && !counts[k];
      var on = k === pickKind;
      c.classList.toggle('is-on', on);
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function paintPicks() {
    if (!lsList) return;
    if (SHARED_LIST) { paintSharedList(); return; }
    if (pickKind === 'saved') { paintSaved(); return; }
    if (lsShare) lsShare.hidden = true;
    if (!picks) return;
    var top = picks.picks || [], all = top.concat(picks.more || []);
    var counts = {};
    all.forEach(function (p) { counts[p.kind] = (counts[p.kind] || 0) + 1; });
    paintChips(counts);
    if (pickKind !== 'all' && !counts[pickKind]) { pickKind = 'all'; paintChips(counts); }
    var list = pickKind === 'all' ? (pickAll ? all : top) : all.filter(function (p) { return p.kind === pickKind; });
    lsTitle.textContent = pickKind !== 'all' ? PICK_KINDS[pickKind] + ' nearby' : (pickAll ? 'Everything nearby' : 'Picked for you nearby');
    lsSub.textContent = picks.where === 'area' ? 'Inside the area you drew'
      : (picks.where === 'me' ? 'Within a 2-mile walk of you' : 'Within a 2-mile walk of the middle of the map');
    lsAll.hidden = !(pickKind === 'all' && !pickAll && all.length > top.length);
    lsList.innerHTML = '';
    sendPickPins(list, all);
    if (!list.length) {
      lsList.appendChild(el('li', 'lsheet__empty', picks.error ? 'Couldn’t load places right now. Move the map a little to try again.'
        : (picks.where === 'area' ? 'No LocalLane places inside that area yet. Try drawing a bigger one.'
          : 'No LocalLane places within 2 miles of here yet. Move the map or draw an area.')));
      return;
    }
    list.forEach(function (p) { lsList.appendChild(pickRow(p)); });
  }
  // ── A plaza's Ask (/plaza/<slug>, plaza_page.py): "a quiet lunch" -> the places that fit, with why ──
  var plazaAnswer = null;   // {q, answer, picks: [{slug, why}]} or {q, error}
  function plazaAsk(query) {
    busy = true;
    form.classList.add('is-busy');
    input.blur();
    plazaAnswer = { q: query, answer: 'Looking through ' + (SHARED_LIST.title || 'the plaza') + '…', picks: [], busy: true };
    paintPicks();
    setSheet('half');
    fetch('/api' + SHARED_LIST.url + '/ask', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
      body: JSON.stringify({ q: query })
    }).then(function (r) { return r.json().catch(function () { return {}; }); }).then(function (d) {
      busy = false;
      form.classList.remove('is-busy');
      plazaAnswer = d && d.ok ? { q: query, answer: d.answer || '', picks: Array.isArray(d.picks) ? d.picks : [] }
                              : { q: query, error: (d && d.error) || 'Something went wrong. Please try again.' };
      pickKind = 'all';
      pickFitNext = true; pickFitYou = false;
      paintPicks();
    }).catch(function () {
      busy = false;
      form.classList.remove('is-busy');
      plazaAnswer = { q: query, error: 'Couldn’t reach the server. Check your connection and try again.' };
      paintPicks();
    });
  }
  function paintPlazaAnswer(all) {
    var bySlug = {};
    all.forEach(function (p) { bySlug[p.slug] = p; });
    var list = [];
    (plazaAnswer.picks || []).forEach(function (g) {
      var p = g && bySlug[g.slug];
      if (p) list.push(Object.assign({}, p, { why: g.why || p.why }));
    });
    paintChips(null);
    lsTitle.textContent = '“' + plazaAnswer.q + '”';
    lsSub.textContent = plazaAnswer.error || plazaAnswer.answer || (list.length ? '' : 'Nothing in ' + SHARED_LIST.title + ' matches that.');
    lsSub.classList.add('is-answer');
    lsSub.classList.toggle('is-busy', !!plazaAnswer.busy);
    lsAll.textContent = 'Show all';
    lsAll.hidden = !!plazaAnswer.busy;
    if (lsShare) lsShare.hidden = true;
    lsList.innerHTML = '';
    if (!plazaAnswer.busy) sendPickPins(list, list);   // only the picks on the map (the rest come back with Show all)
    list.forEach(function (p) { lsList.appendChild(pickRow(p)); });
  }

  // ── A shared list ──
  function paintSharedList() {
    var all = SHARED_LIST.places.map(function (p) { return Object.assign({}, p, { walk: walkFrom(p) }); });
    if (plazaAnswer) { paintPlazaAnswer(all); return; }
    lsSub.classList.remove('is-answer', 'is-busy');
    var counts = {};
    all.forEach(function (p) { counts[p.kind] = (counts[p.kind] || 0) + 1; });
    if (pickKind !== 'all' && !counts[pickKind]) pickKind = 'all';
    paintChips(counts);
    var list = pickKind === 'all' ? all : all.filter(function (p) { return p.kind === pickKind; });
    lsTitle.textContent = SHARED_LIST.title || 'Saved places';
    var n = all.length + (all.length === 1 ? ' place' : ' places');
    lsSub.textContent = (SHARED_LIST.owner ? 'Shared by ' + SHARED_LIST.owner + ' · ' : (SHARED_LIST.where ? SHARED_LIST.where + ' · ' : ''))   // a plaza: where it is
      + (pickKind === 'all' ? n : list.length + ' of ' + n);
    lsAll.hidden = true;
    if (lsShare) lsShare.hidden = true;
    lsList.innerHTML = '';
    // the kind on the pills as pins; a shared list keeps the rest as small dots, a plaza shows only that kind
    sendPickPins(list, /^\/plaza\//.test(SHARED_LIST.url || '') ? list : all);
    list.forEach(function (p) { lsList.appendChild(pickRow(p)); });
    var made = el('li', 'lsheet__made', 'Made with LocalLane. ');
    var a = el('a', '', 'Find places near you');
    a.href = '/walk';
    made.appendChild(a);
    lsList.appendChild(made);
  }

  // ── Saved ──
  function walkFrom(p) {   // minutes on foot from you (or the middle of the map); none when it's far
    var c = meLast ? [meLast.lng, meLast.lat] : (view ? view.center : null);
    if (!c || !isFinite(p.lat) || !isFinite(p.lng)) return null;
    var k = 111320, dx = (p.lng - c[0]) * k * Math.cos(c[1] * Math.PI / 180), dy = (p.lat - c[1]) * k;
    var min = Math.max(1, Math.round(Math.sqrt(dx * dx + dy * dy) * 1.3 / 80));
    return min <= 90 ? min : null;
  }
  function savedCards() {
    return ((saved && saved.places) || []).map(function (p) {
      var key = p.tag && p.tag.key;
      return { slug: p.slug || '', name: p.name, category: p.category, lat: p.lat, lng: p.lng, photo: p.photo, tag: p.tag,
               kind: ['coffee', 'drinks', 'sights', 'shops'].indexOf(key) >= 0 ? key : 'food', walk: walkFrom(p),
               why: (p.address || '').split(',')[0], directions: p.directions };
    });
  }
  function loadSaved() {
    if (!READER.signedIn) { paintPicks(); return; }
    var c = meLast && !movedByHand ? [meLast.lng, meLast.lat] : (view ? view.center : (meLast ? [meLast.lng, meLast.lat] : START.center));
    var mine = ++savedSeq;
    savedFitNext = true;
    fetch('/api/my-places?lat=' + c[1].toFixed(5) + '&lng=' + c[0].toFixed(5), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (mine !== savedSeq) return;
        if (d && d.signedIn === false) READER.signedIn = false;
        saved = d && d.places ? d : { places: [], error: true };
        if (pickKind === 'saved') paintPicks();
      })
      .catch(function () { if (mine === savedSeq) { saved = { places: [], error: true }; if (pickKind === 'saved') paintPicks(); } });
  }
  function paintSaved() {
    paintChips(null);
    lsAll.hidden = true;
    lsTitle.textContent = 'Your saved places';
    lsList.innerHTML = '';
    if (!READER.signedIn) {
      lsSub.textContent = 'Places you save show up here and on the map.';
      if (lsShare) lsShare.hidden = true;
      var li = el('li', 'lsheet__empty', 'Sign in to see your saved places. ');
      var b = el('button', 'lsheet__signin', 'Sign in');
      b.type = 'button';
      b.addEventListener('click', function () {
        if (window.MansfieldSignIn) window.MansfieldSignIn(b, { title: 'Sign in to see your saved places', sub: 'Saved places show up here and on the map.' });
        else location.href = '/account/login?next=' + encodeURIComponent(location.pathname + location.search);
      });
      li.appendChild(b);
      lsList.appendChild(li);
      sendPickPins([], []);
      return;
    }
    if (!saved) { lsSub.textContent = ''; if (lsShare) lsShare.hidden = true; paintPicksLoading(); return; }
    var list = savedCards();
    lsSub.textContent = list.length ? (saved.city ? 'In ' + saved.city + ' · ' : '') + list.length + (list.length === 1 ? ' place' : ' places') : '';
    if (lsShare) lsShare.hidden = !list.some(function (p) { return p.slug; });
    pickFitNext = savedFitNext; pickFitYou = false; savedFitNext = false;   // the map shows your saved places (not you)
    sendPickPins(list, []);
    if (!list.length) {
      lsList.appendChild(el('li', 'lsheet__empty', saved.error ? 'Couldn’t load your saved places right now. Tap Saved to try again.'
        : 'No saved places' + (saved.city ? ' in ' + saved.city : '') + ' yet. Tap the bookmark on a place to save it.'));
      return;
    }
    list.forEach(function (p) { lsList.appendChild(pickRow(p)); });
  }
  if (lsShare) lsShare.addEventListener('click', function () {
    var list = savedCards().filter(function (p) { return p.slug; });
    var who = ((saved && saved.name) || '').split(' ')[0];
    var title = (who ? who + '’s' : 'My') + ' saved places' + (saved && saved.city ? ' in ' + saved.city : '');
    // a list link (/l/...): the places pinned with the list card and the kind pills, not a walk
    shareVia('/api/list-share', { title: title, slugs: list.map(function (p) { return p.slug; }) }, title, lsShare,
             function (t) { say(t.replace(/<[^>]+>/g, ''), false); });
  });
  if (lsheet) {
    lsChips.addEventListener('click', function (e) {
      var c = e.target.closest('.lsheet__chip');
      if (!c) return;
      var was = pickKind;
      pickKind = c.getAttribute('data-kind'); pickAll = false;
      if (SHARED_LIST) { pickFitNext = true; pickFitYou = false; plazaAnswer = null; }   // fit the map to this kind's pins (and leave an Ask answer)
      else if (pickKind === 'saved') { saved = null; loadSaved(); }
      else if (was === 'saved' && picks && picks.where === 'me' && !movedByHand) pickFitNext = true;   // back to you + the picks
      paintPicks();
      lsList.scrollIntoView && lsheet.querySelector('.lsheet__body').scrollTo({ top: 0, behavior: 'smooth' });
    });
    lsAll.addEventListener('click', function () {
      if (SHARED_LIST && plazaAnswer) {   // a plaza: back from an Ask answer to all its places
        plazaAnswer = null; input.value = ''; pickKind = 'all'; pickFitNext = true; pickFitYou = false; paintPicks(); return;
      }
      pickAll = true; paintPicks(); setSheet('full');
    });
    // The handle: drag to any height (it settles on the nearest of peek / half / full), or tap it.
    var dragY = null, dragH = 0, dragAt = 0, dragMoved = false;
    var sizes = function () {
      var H = root.clientHeight, cs = getComputedStyle(lsheet);
      lsheet.style.height = ''; var cur = lsheet.getBoundingClientRect().height;
      var peek = parseFloat(cs.minHeight) || 94;
      var lift = parseFloat(cs.bottom) || 0;   // the card floats this far above the bottom edge
      var halfK = root.classList.contains('has-news') ? 0.6 : (window.innerWidth >= 700 ? 0.54 : 0.52);   // with news, a little taller
      return { peek: peek, half: Math.max(peek, H * halfK), full: H - 60 - lift, now: cur };
    };
    lsGrab.addEventListener('pointerdown', function (e) {
      dragY = e.clientY; dragH = lsheet.getBoundingClientRect().height; dragAt = Date.now(); dragMoved = false;
      lsGrab.setPointerCapture(e.pointerId);
    });
    lsGrab.addEventListener('pointermove', function (e) {
      if (dragY === null) return;
      var dy = e.clientY - dragY;
      if (!dragMoved && Math.abs(dy) < 6) return;
      dragMoved = true;
      lsheet.classList.add('is-dragging');
      lsheet.style.height = Math.max(70, Math.min(root.clientHeight - 40, dragH - dy)) + 'px';
    });
    function endDrag(e) {
      if (dragY === null) return;
      var dy = e.clientY - dragY, fast = Math.abs(dy) / Math.max(1, Date.now() - dragAt) > 0.5;
      dragY = null;
      lsheet.classList.remove('is-dragging');
      if (!dragMoved) {   // a tap: peek <-> half (and full back to half)
        lsheet.style.height = '';
        setSheet(sheetState() === 'half' ? 'peek' : 'half');
        return;
      }
      var h = lsheet.getBoundingClientRect().height, s = sizes(), order = ['peek', 'half', 'full'], at = sheetState();
      var pick = order.reduce(function (best, k) { return Math.abs(s[k] - h) < Math.abs(s[best] - h) ? k : best; }, 'half');
      if (fast && pick === at) { var i = order.indexOf(at); pick = order[Math.max(0, Math.min(2, i + (dy < 0 ? 1 : -1)))]; }   // a flick moves at least one step
      lsheet.style.height = h + 'px';
      void lsheet.offsetHeight;
      lsheet.style.height = '';
      if (pick === at) { lsheet.setAttribute('data-state', ''); lsheet.setAttribute('data-state', at); }
      setSheet(pick);
    }
    lsGrab.addEventListener('pointerup', endDrag);
    lsGrab.addEventListener('pointercancel', endDrag);
    lsGrab.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSheet(sheetState() === 'half' ? 'peek' : 'half'); }
      if (e.key === 'ArrowUp') setSheet(sheetState() === 'peek' ? 'half' : 'full');
      if (e.key === 'ArrowDown') setSheet(sheetState() === 'full' ? 'half' : 'peek');
    });
    // A walk on the map: the card tucks down to just the search bar; the walk cleared: back to half.
    var hadWalk = root.classList.contains('has-walk');
    new MutationObserver(function () {
      var w = root.classList.contains('has-walk');
      if (w === hadWalk) return;
      hadWalk = w;
      setSheet(w ? 'peek' : 'half');
      sendPickPins();
      if (!w) queuePicks();
    }).observe(root, { attributes: true, attributeFilter: ['class'] });
    input.addEventListener('focus', function () { if (sheetState() === 'full') setSheet('half'); });
    // the card's height, for the page (--lsheet-h) and, once it has settled, for the map (sendInsets: bottom)
    var insetTimer = null;
    if (SHARED_LIST) {   // open on the list: the pills say All / Food / Coffee ..., the map fits the pins
      var allChip = lsChips.querySelector('[data-kind="all"]');
      if (allChip) allChip.textContent = 'All';
      if (SHARED_LIST.ask) {   // a plaza: Ask sits at the top of the card
        input.placeholder = 'What are you looking for?';
        input.setAttribute('aria-label', 'What are you looking for in ' + (SHARED_LIST.title || 'this plaza') + '?');
        goBtn.setAttribute('aria-label', 'Ask');
      }
      setSheet('half');
      pickFitNext = true; pickFitYou = false;
      setTimeout(paintPicks, 0);   // once the whole script has run (the rows' bookmark icon is set further down)
    }
    if (window.ResizeObserver) new ResizeObserver(function () {
      sheetHeight();
      clearTimeout(insetTimer);
      insetTimer = setTimeout(sendInsets, 260);
    }).observe(lsheet);
    sheetHeight();
    // Drawing: Cancel leaves the map as it was
    document.getElementById('lsheet-draw-cancel').addEventListener('click', function () {
      post({ type: 'mansfield:draw-circle', on: false });
      setDrawBtn(false);
      msg.hidden = true;
    });
  }
  Array.prototype.forEach.call(root.querySelectorAll('.walkplan__idea'), function (b) {
    b.addEventListener('click', function () { setDrawer(false); input.value = b.textContent; ask(b.textContent); });
  });

  // ── Showing a walk ────────────────────────────────────────────────────
  function showPlan(d) {
    plan = { query: d.query || '', title: d.title || 'Your walk', intro: d.intro || '', note: d.note || '',
             stops: d.stops || [], key: d.key || '', map: d.map || '', open: d.open || '' };
    legs = durations = null;
    saved = false;
    try { history.replaceState(null, '', homePath(plan.open) || HOME); } catch (e) {}
    root.classList.add('has-walk');
    setTabsOn(false);   // a walk on the map: News and Saved tuck away
    setTools(false);
    showTab();   // a new walk: the This week tab comes back
    syncIdle();
    intro.hidden = true; hideCoach();
    listBtn.hidden = false;
    clearBtn.hidden = false;
    clearBtn.querySelector('span').textContent = 'New walk';
    input.placeholder = 'Change it: "make it 5 stops", "swap stop 2"…';
    loadMap(plan.map, 'walk');
    renderSheet();
    checkSaved();
    say((plan.intro || plan.title) + (plan.note ? ' ' + plan.note : ''), true);
  }

  // A drawn area from a shared link: its middle, and how far its farthest corner is (metres).
  function areaFrom(poly) {
    var pts = poly.map(function (p) { return [Number(p[0]), Number(p[1])]; }).filter(function (p) { return isFinite(p[0]) && isFinite(p[1]); });
    var lng = 0, lat = 0;
    pts.forEach(function (p) { lng += p[0]; lat += p[1]; });
    lng /= pts.length; lat /= pts.length;
    var far = 0;
    pts.forEach(function (p) {
      var dx = (p[0] - lng) * 111320 * Math.cos(lat * Math.PI / 180), dy = (p[1] - lat) * 110540;
      far = Math.max(far, Math.sqrt(dx * dx + dy * dy));
    });
    return { center: [lng, lat], radius: Math.max(50, Math.round(far)), polygon: pts };
  }

  // A walk opened from a link (/walk?s=slug,slug&t=Title), e.g. a saved route.
  // A shared walk (/w/<code>) comes in window.SHARED_WALK, with its names and the area it was drawn in.
  // /walk?go=<listing>&t=<name> is "walk me there": one stop, and the map starts
  // its own navigation from the walker right away (My places' Directions uses it).
  function showLinked(qOverride) {
    var q = qOverride || new URLSearchParams(location.search || '');
    var shared = qOverride ? null : (window.SHARED_WALK || null);
    var go = q.get('go') || '';
    var names = {};
    var s;
    if (go) {
      s = [go];
      names[go] = String(q.get('t') || '');
    } else if (shared && Array.isArray(shared.stops)) {
      s = shared.stops.map(function (x) { names[x.slug] = x.name || ''; return String(x.slug || ''); });
    } else {
      s = (q.get('s') || '').split(',');
    }
    s = s.filter(function (x) { return /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/.test(x); }).slice(0, 25);
    if (s.length < (go ? 1 : 2) || !origin) return false;
    var title = go ? 'Walk to ' + (names[go] || 'this place') : String((shared ? shared.title : q.get('t')) || 'Your walk');
    title = title.slice(0, 120);
    if (shared && Array.isArray(shared.area) && shared.area.length >= 4) {
      circle = areaFrom(shared.area);
      paintArea();
    }
    plan = { query: title, title: title, intro: '', note: '', key: '', navigate: !!go,
             open: qOverride ? HOME + '?' + q.toString() : location.pathname + location.search,
             share: shared ? '/w/' + shared.code : '',
             stops: s.map(function (slug) { return { slug: slug, name: names[slug] || '', category: '', group: 'other', lat: null, lng: null, why: '' }; }),
             map: directory + '/embed/route-map?' + new URLSearchParams({ s: s.join(','), t: title, style: 'mansfield', mode: 'story' }).toString() };
    if (shared) say(title + ' · ' + s.length + ' stops. Ask to change it, or plan your own.', true);
    root.classList.add('has-walk');
    setTabsOn(false);   // a walk on the map: News and Saved tuck away
    setTools(false);
    showTab();   // a new walk: the This week tab comes back
    syncIdle();
    intro.hidden = true; hideCoach();
    listBtn.hidden = false;
    clearBtn.hidden = false;
    clearBtn.querySelector('span').textContent = 'New walk';
    input.placeholder = 'Change it: "make it 5 stops", "swap stop 2"…';
    loadMap(plan.map, 'walk');
    return true;
  }

  // A hotel link opens with the hotel's walk from the door already on the map, ready to Start.
  // (Its other walks and favourites are in Guide; "New walk" goes back to the open map.)
  function hotelDoorWalk() {
    var w = HOTEL && HOTEL.walk;
    if (!w || !w.s || groupLink) return false;
    if (!showLinked(new URLSearchParams({ s: w.s, t: w.title || 'A walk from our door' }))) return false;
    if (!HOTEL.preview) { try { localStorage.setItem('mf-hotel-welcomed-' + HOTEL.slug, '1'); } catch (e) {} }
    say('Welcome from ' + HOTEL.name + '! Here’s our walk from the door: ' + (w.title || 'a walk from our door') +
        '. Tap Start when you’re ready, or open Guide for our favourite places.', true, true);
    return true;
  }

  // ── Clearing the walk ─────────────────────────────────────────────────
  // Back to the explore map, at the same spot, ready for a new question.
  function clearWalk() {
    var hadWalk = !!plan;
    showTab();   // a fresh start: the "This week" tab is back
    plan = null;
    syncIdle();
    sendInsets();
    legs = durations = null;
    saved = false;
    closeSheet();
    root.classList.remove('has-walk', 'is-walking', 'has-panel');
    setTools(false);
    listBtn.hidden = true;
    clearBtn.hidden = true;
    input.value = '';
    input.placeholder = 'e.g. food in this area';
    try { history.replaceState(null, '', HOME); } catch (e) {}
    // A completely fresh start: the drawn area goes too, and the new map comes up with no pins or outline.
    if (circle) { circle = null; post({ type: 'mansfield:circle-clear' }); }
    if (drawBtn.classList.contains('is-on')) post({ type: 'mansfield:draw-circle', on: false });
    post({ type: 'mansfield:pins', pins: [] });
    paintArea();
    loadMap(exploreUrl(), 'explore');
    if (HOTEL) setTabsOn(true);
    if (sugg && !sugg.hidden && suggTrack.children.length) msg.hidden = true;   // the walk-idea cards are back: they say it
    else say(hadWalk ? 'Walk cleared. Ask for a new walk below.' : 'Area cleared. Draw a new one, or just ask below.', false);
  }
  clearBtn.addEventListener('click', clearWalk);
  intro.querySelector('.walkplan__intro-close').addEventListener('click', function () { intro.hidden = true; });
  intro.querySelector('.walkplan__got-it').addEventListener('click', function () {
    intro.hidden = true;
    if (HOTEL) setDrawer(true);   // a hotel guide: straight to the hotel's favourites and walks
    else input.focus();
  });
  // First visit (remembered on this device), and always straight after sign-up (?hello=1):
  // a short tour of hint bubbles (Next / Skip), one per feature. Hotel guides keep their welcome card.
  function welcome() {
    var KEY = HOTEL ? 'mf-hotel-welcomed-' + HOTEL.slug : 'mf-walk-welcomed';
    var hello = !HOTEL && /[?&]hello=1(&|$)/.test(location.search);
    if (hello) {   // tidy the address so a refresh or a shared link doesn't bring the tour back
      try {
        var q = location.search.replace(/([?&])hello=1(&|$)/, function (m, a, b) { return b ? a : ''; });
        history.replaceState(history.state, '', location.pathname + (q === '?' ? '' : q) + location.hash);
      } catch (e) {}
    }
    var always = hello || !!(HOTEL && HOTEL.preview);   // the hotel builder's preview always shows the card
    try {
      if (localStorage.getItem(KEY) && !always) return;
      if (!(HOTEL && HOTEL.preview)) localStorage.setItem(KEY, '1');
    } catch (e) { if (!always) return; }   // no storage (private mode): skip it rather than show it every time
    if (HOTEL || !coach) { intro.hidden = false; return; }
    startCoach(hello);
  }

  // ── The hint tour ──
  // side: where the bubble sits next to the thing it points at. tabs: the News/Saved tabs have to be showing.
  var coach = document.getElementById('walkplan-coach');
  var tips = [], tipAt = 0, tip = null, tabsByCoach = false, coachHello = false, coachTimer = null;
  function coachTips() {
    return [
      { el: drawBtn, side: 'above', h: 'Draw an area',
        t: 'Tap the pencil, then circle any part of the map with your finger. We’ll pick the best places inside it.' },
      { el: document.getElementById('walkplan-ask'), side: 'above', h: 'Or just ask',
        t: 'Type it or tap the mic: “3 cozy cafés near me”, “a rainy-day walk”.' },
      { el: document.getElementById('walkplan-nav'), side: 'below', h: 'Your places and account',
        t: 'Places you saved, routes you built, friends and your account: all up here.' },
      { el: newsBox && !newsBox.hidden ? newsBox : null, side: 'above', h: 'News near you',
        t: 'Walks to try, stories and walks other people shared nearby. Swipe sideways for more.' },
    ].filter(function (x) { return x.el; });
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function placeCoach() {
    if (!coach || coach.hidden || !tip) return;
    if (tip.tabs && !root.classList.contains('tabs-on')) { tabsByCoach = true; setTabsOn(true); }
    var box = (coach.offsetParent || root).getBoundingClientRect(), r = tip.el.getBoundingClientRect();
    var w = coach.offsetWidth, h = coach.offsetHeight, W = box.width, H = box.height, gap = 14;
    var x = r.left - box.left, y = r.top - box.top, cx = x + r.width / 2, cy = y + r.height / 2, left, top, arrow;
    if (tip.side === 'left' || tip.side === 'right') {
      top = clamp(cy - h / 2, 12, H - h - 12);
      left = clamp(tip.side === 'left' ? x - w - gap : x + r.width + gap, 12, W - w - 12);
      arrow = clamp(cy - top, 22, h - 22);
    } else {
      left = clamp(cx - w / 2, 12, W - w - 12);
      top = tip.side === 'above' ? y - h - gap : y + r.height + gap;
      arrow = clamp(cx - left, 22, w - 22);
    }
    coach.style.left = left + 'px';
    coach.style.top = top + 'px';
    coach.style.setProperty('--arrow', arrow + 'px');
  }
  function coachStep(i) {
    if (tip) tip.el.classList.remove('is-coached');
    tipAt = i; tip = tips[i];
    var last = i === tips.length - 1;
    coach.querySelector('.walkplan__coach-kicker').textContent = (coachHello && i === 0 ? 'You’re all set · ' : '') + (i + 1) + ' of ' + tips.length;
    coach.querySelector('.walkplan__coach-h').textContent = tip.h;
    coach.querySelector('.walkplan__coach-text').textContent = tip.t;
    coach.querySelector('.walkplan__coach-next').textContent = last ? 'Done' : 'Next';
    coach.querySelector('.walkplan__coach-skip').hidden = last;
    Array.prototype.forEach.call(coach.querySelectorAll('.walkplan__coach-dot'), function (d, k) { d.classList.toggle('is-on', k === i); });
    coach.setAttribute('data-side', tip.side);
    tip.el.classList.add('is-coached');
    // the tabs slide in first; then the bubble pops in beside its feature
    coach.classList.remove('is-in');
    coach.style.visibility = 'hidden';
    clearTimeout(coachTimer);
    var tabsComing = tip.tabs && !root.classList.contains('tabs-on');
    if (tip.tabs) { if (tabsComing) tabsByCoach = true; setTabsOn(true); }
    coachTimer = setTimeout(function () {
      placeCoach();
      coach.style.visibility = '';
      void coach.offsetWidth;
      coach.classList.add('is-in');
    }, tabsComing ? 340 : 30);
  }
  function startCoach(hello) {
    tips = coachTips();
    if (!tips.length) return;
    coachHello = hello;
    coach.querySelector('.walkplan__coach-dots').innerHTML = tips.map(function () { return '<span class="walkplan__coach-dot"></span>'; }).join('');
    coach.hidden = false;
    coachStep(0);
    window.addEventListener('resize', placeCoach);
  }
  function hideCoach() {
    if (!coach || coach.hidden) return;
    clearTimeout(coachTimer);
    coach.hidden = true;
    coach.classList.remove('is-in');
    if (tip) tip.el.classList.remove('is-coached');
    tip = null;
    if (tabsByCoach && !plan) setTabsOn(false);   // put the map back the way it was
    tabsByCoach = false;
    window.removeEventListener('resize', placeCoach);
  }
  if (coach) {
    coach.querySelector('.walkplan__coach-next').addEventListener('click', function () {
      if (tipAt < tips.length - 1) coachStep(tipAt + 1); else hideCoach();
    });
    coach.querySelector('.walkplan__coach-skip').addEventListener('click', hideCoach);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') hideCoach(); });
    // using the feature it points at ends the tour (Draw area does this in its own handler)
    root.addEventListener('click', function (e) {
      if (tip && tip.el !== drawBtn && tip.el.contains(e.target)) hideCoach();
    }, true);
  }

  // ── "My places" (right edge): the reader's saved places in this city ──
  // Opens with the tab (tap it, or pull it to the left); only the × closes it.
  // Fresh from /api/my-places every time it opens (they may have just saved one
  // from the map). From 3 places it's a ranking: arrows reorder it, and the top
  // ones can be shared as a link that opens them on the map in that order.
  var minePull = document.getElementById('walkplan-mine-pull');
  var mine = document.getElementById('walkplan-mine');
  var mineList = document.getElementById('walkplan-mine-list');
  var mineStops = document.getElementById('walkplan-mine-stops');   // a route's or group map's stops, under its little map
  var mineNote = document.getElementById('walkplan-mine-note');
  var mineFoot = document.getElementById('walkplan-mine-foot');
  var mineTitle = document.getElementById('walkplan-mine-title');
  var mineData = null, mineSaveTimer = null;
  var mineView = 'places';   // 'places' (the ranking), 'routes' (routes they built), 'groups' (friends' maps) or 'account'
  var mineAcct = document.getElementById('walkplan-mine-acct');
  var myRoutes = null;       // [{id, title, stops: [{slug, name}]}] once loaded
  var building = null;       // the route being built or edited: {id, title, picks: [{slug, name}]}
  var mineTabs = document.getElementById('walkplan-mine-tabs');
  var mineSearch = document.getElementById('walkplan-mine-search'), mineQ = document.getElementById('walkplan-mine-q');
  var mineSugg = document.getElementById('walkplan-mine-sugg');
  var mineCity = null, mineAsk = null;   // a city they picked, or a search to look up (null, null: the map's city)
  var mineEditing = false;
  var transfer = null;       // Google & Apple Maps: {kind: 'places'|'route', id, title} while that view is open   // the ranking's arrows only show after "Edit" (until "Done")
  var mineBackFromView = false;   // a listing opened with "View": closing it brings My places back
  function setMine(open, keep) {
    if (!mine) return;
    if (open) setDrawer(false);
    root.classList.toggle('mine-open', open);
    mine.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (typeof sendInsets === 'function') sendInsets();   // the map: how much of it the list covers
    minePull.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && keep && mineData) { paintMineView(); return; }   // back from a listing: same city, same list
    if (open) { mineCity = null; mineAsk = null; mineEditing = false; transfer = null; if (mineQ) mineQ.value = ''; loadMine(); }
    else if (typeof stopGroupPoll === 'function') stopGroupPoll();
  }
  function loadMine() {
    var c = (view && view.center) || START.center;
    mineNote.textContent = 'Loading your places…';
    fetch('/api/my-places?lat=' + c[1].toFixed(5) + '&lng=' + c[0].toFixed(5) + (mineCity ? '&city=' + encodeURIComponent(mineCity) : '') +
          (mineAsk ? '&q=' + encodeURIComponent(mineAsk) : ''),
          { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) { mineData = d; paintMineView(); })
      .catch(function () { mineNote.textContent = 'Couldn’t load your places. Check your connection and try again.'; });
  }
  // Which view the panel shows: the ranking, the reader's routes, or the route builder.
  function paintMineView() {
    if (mineTabs) {
      mineTabs.hidden = !!(building || group || groupNew || transfer);
      Array.prototype.forEach.call(mineTabs.querySelectorAll('[data-mine-view]'), function (b) {
        b.setAttribute('aria-selected', b.getAttribute('data-mine-view') === mineView ? 'true' : 'false');
      });
    }
    stopGroupPoll();
    mineNote.classList.remove('has-edit');   // only the ranking's note carries the Edit button
    if (mineSearch) mineSearch.hidden = true;   // the city search is for the Places view (paintMine shows it)
    if (mineSugg) mineSugg.hidden = true;
    if (mineStops) mineStops.innerHTML = '';
    if (!building && !group) miniHide();
    var acctOn = mineView === 'account' && !(transfer || building || groupNew || group);
    mine.classList.toggle('is-acct', acctOn);
    if (mineAcct) mineAcct.hidden = !acctOn;
    if (acctOn) { mineTitle.textContent = 'Account'; return; }
    if (transfer) paintTransfer();
    else if (building) paintBuilder();
    else if (groupNew) paintGroupNew();
    else if (group) paintGroup();
    else if (mineView === 'routes') paintRoutes();
    else if (mineView === 'groups') paintGroups();
    else paintMine();
  }
  function routablePlaces() { return ((mineData && mineData.places) || []).filter(function (p) { return p.slug; }); }
  function buildButton(label) {
    var b = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost', label || '+ Build a route');
    b.type = 'button';
    b.addEventListener('click', function () { building = { id: '', title: '', picks: [] }; paintMineView(); });
    return b;
  }
  function paintMine() {
    var d = mineData || {}, places = d.places || [], from = d.rankFrom || 3;
    mineTitle.textContent = d.missing ? 'My ' + d.missing : d.city ? 'My ' + d.city : 'My places here';
    mineList.innerHTML = '';
    mineFoot.innerHTML = '';
    if (mineSearch) mineSearch.hidden = !d.signedIn || !(d.cities || []).length;
    if (d.missing) {   // a city they searched for, with nothing saved there yet
      mineNote.textContent = '';
      var none = el('li', 'walkplan__mine-empty', 'No saved places in ' + d.missing + ' yet. ');
      var others = (d.cities || []).map(function (c) { return c.name; });
      if (others.length) none.appendChild(document.createTextNode('You have places in ' + others.slice(0, 3).join(', ') + (others.length > 3 ? ' and more' : '') + '.'));
      mineList.appendChild(none);
      return;
    }
    if (!d.signedIn) {
      mineNote.innerHTML = 'Save places from the map and build <b>your own ranking</b> to share with friends.';
      var a = el('a', 'walkplan__acct-btn', 'Sign in to start');
      a.href = '/account/login?next=/walk';
      mineFoot.appendChild(a);
      return;
    }
    if (!places.length) {
      mineNote.textContent = '';
      mineList.appendChild(el('li', 'walkplan__mine-empty',
        'Tap a pin on the map and press “+ Save”. Once you’ve saved ' + from + ' places here, your ranking starts and you can share it.'));
      mineFoot.appendChild(buildButton());
      mineFoot.appendChild(mapsButton({ kind: 'places' }, 'Import from Google or Apple Maps'));
      return;
    }
    var ranked = !!d.ranked;
    if (!ranked) mineEditing = false;
    if (ranked) {
      // The arrows stay out of the way until "Edit"; "Done" puts them away again.
      mineNote.innerHTML = mineEditing ? '<span>Use the arrows to put <b>your favourite</b> first.</span>' : '';
      if (!mineEditing) mineNote.appendChild(el('span', '', 'Your ranking' + (d.city ? ' in ' + d.city : '') + '.'));
      var edit = el('button', 'walkplan__mine-edit' + (mineEditing ? ' is-done' : ''), mineEditing ? 'Done' : 'Edit');
      edit.type = 'button';
      edit.setAttribute('aria-pressed', mineEditing ? 'true' : 'false');
      edit.addEventListener('click', function () { mineEditing = !mineEditing; paintMine(); });
      mineNote.appendChild(edit);
      mineNote.classList.add('has-edit');
    } else {
      mineNote.classList.remove('has-edit');
      var left = from - places.length;
      mineNote.innerHTML = 'Save <b>' + left + ' more place' + (left === 1 ? '' : 's') + '</b> here to start your ranking.';
    }
    places.forEach(function (p, i) {
      var li = el('li', 'walkplan__mine-item');
      li.appendChild(el('span', 'walkplan__mine-rank' + (ranked ? '' : ' is-dot'), ranked ? String(i + 1) : '•'));
      var th = el('span', 'walkplan__mine-thumb');
      if (p.photo) th.style.backgroundImage = 'url("' + String(p.photo).replace(/["\\]/g, '') + '")';
      li.appendChild(th);
      var body = el('span', 'walkplan__mine-body');
      body.appendChild(el('span', 'walkplan__mine-name', p.name));
      if (p.peanut) body.appendChild(peanutMark('Peanut-free'));
      var meta = el('span', 'walkplan__mine-meta', (p.category ? p.category + ' · ' : ''));
      if (p.slug) {   // our own walking navigation, from where you are to this place
        var dir = el('a', '', 'Directions');
        dir.href = HOME + '?' + new URLSearchParams({ go: p.slug, t: p.name }).toString();
        dir.addEventListener('click', function (e) { e.preventDefault(); walkTo(p); });
        meta.appendChild(dir);
        // View: the place's full listing, opened on the map just like tapping its pin (back brings the list back).
        meta.appendChild(document.createTextNode(' \u00b7 '));
        var see = el('a', 'walkplan__mine-view', 'View');
        see.href = directory ? directory + '/listing/' + encodeURIComponent(p.slug) : '#';
        see.addEventListener('click', function (e) { e.preventDefault(); viewListing(p); });
        meta.appendChild(see);
      }
      body.appendChild(meta);
      li.appendChild(body);
      if (ranked && mineEditing) {
        var mv = el('span', 'walkplan__mine-move');
        var up = el('button', '', '▲'), down = el('button', '', '▼');
        up.type = down.type = 'button';
        up.setAttribute('aria-label', 'Move ' + p.name + ' up');
        down.setAttribute('aria-label', 'Move ' + p.name + ' down');
        up.disabled = i === 0;
        down.disabled = i === places.length - 1;
        up.addEventListener('click', function () { moveMine(i, -1); });
        down.addEventListener('click', function () { moveMine(i, 1); });
        mv.appendChild(up); mv.appendChild(down);
        li.appendChild(mv);
      }
      mineList.appendChild(li);
    });
    if (ranked) {
      var shareable = places.filter(function (p) { return p.slug; }).slice(0, 10);
      if (shareable.length >= 2) {
        var b = el('button', 'walkplan__acct-btn');
        b.type = 'button';
        b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-share"/></svg>';
        b.appendChild(document.createTextNode('Share my top ' + shareable.length));
        b.addEventListener('click', function () { shareMine(shareable, b); });
        mineFoot.appendChild(b);
      }
    }
    mineFoot.appendChild(buildButton());   // saved places or any place from the directory search
    mineFoot.appendChild(mapsButton({ kind: 'places' }));
  }
  function mapsButton(what, label) {
    var b = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost walkplan__maps-btn', label || 'Google & Apple Maps');
    b.type = 'button';
    b.addEventListener('click', function () { transfer = what; paintMineView(); });
    return b;
  }

  // ── Google & Apple Maps: take a list out, bring one in ────────────────
  // Neither lets another app write into someone's lists, so "out" is a file Google My Maps imports in one
  // go, plus each place opening in Google or Apple Maps to Save / Add to Guide one by one. "In" is a Google
  // Takeout list file or pasted Google / Apple Maps links (maps_transfer.py matches them to the directory).
  function exportQuery() {
    if (transfer.kind === 'route') return 'kind=route&id=' + encodeURIComponent(transfer.id);
    var c = (view && view.center) || START.center;
    return 'kind=places&lat=' + c[1].toFixed(5) + '&lng=' + c[0].toFixed(5) +
           (mineData && mineData.city ? '&city=' + encodeURIComponent(mineData.city) : '');
  }
  function paintTransfer() {
    var t = transfer, city = (mineData && mineData.city) || '';
    var listName = t.kind === 'route' ? t.title : (city ? 'My ' + city : 'My places');
    mineTitle.textContent = 'Google & Apple Maps';
    mineNote.innerHTML = '';
    mineNote.appendChild(document.createTextNode('Take '));
    mineNote.appendChild(el('b', '', listName));
    mineNote.appendChild(document.createTextNode(t.kind === 'route' ? ' to Google or Apple Maps.' : ' to Google or Apple Maps, or bring a list in.'));
    mineList.innerHTML = '';
    mineFoot.innerHTML = '';
    var back = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost', '\u2190 Back');
    back.type = 'button';
    back.addEventListener('click', function () { var wasRoute = t.kind === 'route'; transfer = null; if (wasRoute) mineView = 'routes'; paintMineView(); });
    mineFoot.appendChild(back);

    // 1. Google My Maps file
    var out = el('li', 'walkplan__mx');
    out.appendChild(el('h3', 'walkplan__mx-h', 'Save to Google Maps in one go'));
    var file = el('a', 'walkplan__acct-btn walkplan__mx-file', 'Download for Google My Maps');
    file.href = '/api/maps-export?' + exportQuery() + '&format=kml';
    file.setAttribute('download', '');
    out.appendChild(file);
    var how = el('p', 'walkplan__mx-hint', 'On a computer, open ');
    var mm = el('a', '', 'Google My Maps');
    mm.href = 'https://www.google.com/maps/d/'; mm.target = '_blank'; mm.rel = 'noopener';
    how.appendChild(mm);
    how.appendChild(document.createTextNode(', create a map, press Import and pick this file. It then shows in the Google Maps app under Saved \u2192 Maps.'));
    out.appendChild(how);
    mineList.appendChild(out);

    // 2. One by one, in either app
    var one = el('li', 'walkplan__mx');
    one.appendChild(el('h3', 'walkplan__mx-h', 'Or save them one by one'));
    one.appendChild(el('p', 'walkplan__mx-hint', 'Each place opens in the app: tap Save in Google Maps, or Add to Guide in Apple Maps, then come back for the next one.'));
    var rows = el('ol', 'walkplan__mx-list');
    rows.appendChild(el('li', 'walkplan__mx-wait', 'Loading the places\u2026'));
    one.appendChild(rows);
    mineList.appendChild(one);
    fetch('/api/maps-export?' + exportQuery(), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (transfer !== t) return;
        rows.innerHTML = '';
        if (!d.places || !d.places.length) { rows.appendChild(el('li', 'walkplan__mx-wait', d.error || 'No places here yet.')); return; }
        d.places.forEach(function (p, i) {
          var li = el('li', 'walkplan__mx-row');
          var txt = el('span', 'walkplan__mx-name', (i + 1) + '. ' + p.name);
          li.appendChild(txt);
          [['Google', p.google], ['Apple', p.apple]].forEach(function (pair) {
            var a = el('a', 'walkplan__mx-go', pair[0]);
            a.href = pair[1]; a.target = '_blank'; a.rel = 'noopener';
            a.setAttribute('aria-label', 'Open ' + p.name + ' in ' + pair[0] + ' Maps');
            a.addEventListener('click', function () { li.classList.add('is-done'); a.classList.add('is-done'); });
            li.appendChild(a);
          });
          rows.appendChild(li);
        });
      })
      .catch(function () { rows.innerHTML = ''; rows.appendChild(el('li', 'walkplan__mx-wait', 'Couldn’t load the places. Try again.')); });

    if (t.kind !== 'places') return;
    // 3. Bring a list in
    var inn = el('li', 'walkplan__mx');
    inn.appendChild(el('h3', 'walkplan__mx-h', 'Import a list'));
    var h1 = el('p', 'walkplan__mx-hint', 'From Google Maps: download your lists at ');
    var to = el('a', '', 'takeout.google.com');
    to.href = 'https://takeout.google.com/'; to.target = '_blank'; to.rel = 'noopener';
    h1.appendChild(to);
    h1.appendChild(document.createTextNode(' (pick only \u201cSaved\u201d), unzip it, and choose the list\u2019s .csv file.'));
    inn.appendChild(h1);
    var pick = el('input', 'walkplan__mx-input');
    pick.type = 'file'; pick.accept = '.csv,text/csv';
    pick.setAttribute('aria-label', 'Google Maps list file (.csv)');
    inn.appendChild(pick);
    inn.appendChild(el('p', 'walkplan__mx-hint', 'Or paste Google Maps or Apple Maps place links, one per line (Share \u2192 Copy link in either app).'));
    var links = el('textarea', 'walkplan__mx-input walkplan__mx-links');
    links.rows = 3; links.placeholder = 'https://maps.app.goo.gl/\u2026';
    links.setAttribute('aria-label', 'Google Maps or Apple Maps links');
    inn.appendChild(links);
    var cityIn = el('input', 'walkplan__mx-input');
    cityIn.type = 'text'; cityIn.maxLength = 60; cityIn.value = city;
    cityIn.placeholder = 'Which city is the list for? e.g. Paris';
    cityIn.setAttribute('aria-label', 'City of the list');
    inn.appendChild(cityIn);
    var go = el('button', 'walkplan__acct-btn', 'Import to My places');
    go.type = 'button';
    var res = el('p', 'walkplan__mx-result');
    res.setAttribute('role', 'status');
    inn.appendChild(go);
    inn.appendChild(res);
    mineList.appendChild(inn);
    go.addEventListener('click', function () {
      var f = pick.files && pick.files[0];
      if (!f && !links.value.trim()) { res.textContent = 'Pick a list file or paste some links first.'; return; }
      if (f && f.size > 300000) { res.textContent = 'That file is too big. Try one list at a time.'; return; }
      go.disabled = true; go.textContent = 'Importing\u2026';
      res.textContent = 'Finding your places. A long list can take a minute.';
      var c = (view && view.center) || START.center;
      (f ? f.text() : Promise.resolve('')).then(function (csv) {
        return routeApi('POST', '/api/my-places/import', { csv: csv, links: links.value, city: cityIn.value.trim(), lat: c[1], lng: c[0] });
      }).then(function (r) {
        go.disabled = false; go.textContent = 'Import to My places';
        if (!r.ok) { res.textContent = (r.d && r.d.error) || 'Couldn’t import that. Try again.'; return; }
        var d = r.d, n = (d.added || []).length, bits = [];
        bits.push(n ? 'Added ' + n + ' place' + (n === 1 ? '' : 's') + ' to My places.' : 'No new places added.');
        if (d.already) bits.push(d.already + ' ' + (d.already === 1 ? 'was' : 'were') + ' already saved.');
        if ((d.missing || []).length) bits.push('Couldn’t find: ' + d.missing.slice(0, 6).join(', ') + (d.missing.length > 6 ? ' and ' + (d.missing.length - 6) + ' more' : '') + '.');
        if (d.over) bits.push('You’ve hit today’s limit for finding new places; import the rest tomorrow.');
        if (d.full) bits.push('My places is full. Remove some places to add more.');
        res.textContent = bits.join(' ');
        pick.value = ''; links.value = '';
        if (n) {   // show the new places when they go back
          fetch('/api/my-places?' + exportQuery().replace('kind=places&', ''), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
            .then(function (x) { return x.json(); }).then(function (md) { mineData = md; }).catch(function () {});
        }
      }, function () { go.disabled = false; go.textContent = 'Import to My places'; res.textContent = 'Couldn’t reach the server. Try again.'; });
    });
  }

  // Search by city: their own cities come up as they type (and when the box is empty, all of them);
  // Enter looks the name up, so "Wien" finds Vienna and a city with nothing saved says so.
  function showCity(name, q) {
    mineCity = name || null; mineAsk = q || null;
    mineSugg.hidden = true;
    mineQ.value = '';
    mineQ.blur();
    loadMine();
  }
  function paintSugg() {
    var cities = (mineData && mineData.cities) || [], t = mineQ.value.trim().toLowerCase();
    var hits = cities.filter(function (c) { return !t || c.name.toLowerCase().indexOf(t) >= 0; });
    mineSugg.innerHTML = '';
    hits.slice(0, 8).forEach(function (c) {
      var li = el('li'), b = el('button', c.name === (mineData && mineData.city) ? 'is-on' : '', c.name);
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.appendChild(el('span', '', c.count + (c.count === 1 ? ' place' : ' places')));
      b.addEventListener('mousedown', function (e) { e.preventDefault(); });   // keep the box focused until the click lands
      b.addEventListener('click', function () { showCity(c.name); });
      li.appendChild(b); mineSugg.appendChild(li);
    });
    if (!hits.length && t) {
      var li2 = el('li'), s = el('button', '', 'Search “' + mineQ.value.trim() + '”');
      s.type = 'button';
      s.addEventListener('mousedown', function (e) { e.preventDefault(); });
      s.addEventListener('click', function () { showCity(null, mineQ.value.trim()); });
      li2.appendChild(s); mineSugg.appendChild(li2);
    }
    mineSugg.hidden = !mineSugg.children.length;
  }
  if (mineQ) {
    mineQ.addEventListener('focus', paintSugg);
    mineQ.addEventListener('input', paintSugg);
    mineQ.addEventListener('blur', function () { setTimeout(function () { mineSugg.hidden = true; }, 150); });
    mineQ.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { mineSugg.hidden = true; mineQ.blur(); return; }
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var t = mineQ.value.trim();
      if (!t) { showCity(null, null); return; }   // empty: back to the map's city
      var exact = ((mineData && mineData.cities) || []).filter(function (c) { return c.name.toLowerCase() === t.toLowerCase(); })[0];
      showCity(exact ? exact.name : null, exact ? null : t);
    });
  }

  // ── My routes: the ones they built ("Date night") ─────────────────────
  function routeApi(method, url, body) {
    return fetch(url, { method: method, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
      body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); });
  }
  function paintRoutes() {
    var d = mineData || {};
    mineTitle.textContent = 'My routes';
    mineList.innerHTML = '';
    mineFoot.innerHTML = '';
    if (!d.signedIn) {
      mineNote.innerHTML = 'Build your own routes from places you save: a <b>date night</b>, your favourite coffee loop, a tour for friends.';
      var a = el('a', 'walkplan__acct-btn', 'Sign in to start');
      a.href = '/account/login?next=/walk';
      mineFoot.appendChild(a);
      return;
    }
    if (myRoutes === null) {
      mineNote.textContent = 'Loading your routes…';
      fetch('/api/my-routes', { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (res) { myRoutes = res.routes || []; if (mineView === 'routes' && !building) paintRoutes(); })
        .catch(function () { mineNote.textContent = 'Couldn’t load your routes. Check your connection and try again.'; });
      return;
    }
    var canBuild = true;   // saved places or any place from the directory search
    if (!myRoutes.length) {
      mineNote.innerHTML = 'Make your own: a <b>date night</b>, your favourite coffee loop, a tour for friends.';
    } else {
      mineNote.textContent = '';
    }
    // Each route is a small card: its name, its stops and Open on map; Share and ⋯ (everything else) beside the name.
    var ICON_SHARE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3.5M7.5 8 12 3.5 16.5 8M5 12v7.5h14V12"/></svg>';
    var ICON_MORE = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
    var openMenu = null;   // the card whose ⋯ list is open (one at a time)
    myRoutes.forEach(function (rt) {
      var li = el('li', 'walkplan__route');
      var head = el('div', 'walkplan__route-head');
      head.appendChild(el('p', 'walkplan__route-title', rt.title));
      function iconBtn(cls, svg, label, fn) {
        var b = el('button', 'walkplan__route-icon ' + cls);
        b.type = 'button';
        b.innerHTML = svg;   // fixed icons only
        b.setAttribute('aria-label', label);
        b.title = label;
        b.addEventListener('click', function (e) { e.stopPropagation(); fn(b); });
        head.appendChild(b);
        return b;
      }
      iconBtn('', ICON_SHARE, 'Share ' + rt.title, function (b) { shareList(rt.title, rt.stops, b); });
      var more = iconBtn('is-more', ICON_MORE, 'More for ' + rt.title, function () {
        var open = !li.classList.contains('is-open');
        if (openMenu && openMenu !== li) { openMenu.classList.remove('is-open'); openMenu.querySelector('.is-more').setAttribute('aria-expanded', 'false'); }
        li.classList.toggle('is-open', open);
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
        openMenu = open ? li : null;
      });
      more.setAttribute('aria-expanded', 'false');
      li.appendChild(head);
      var names = rt.stops.map(function (x) { return x.name; });
      li.appendChild(el('p', 'walkplan__route-stops', rt.stops.length + ' stops · ' + names.join(' → ')));
      var open = el('button', 'walkplan__route-open', 'Open on map');
      open.type = 'button';
      open.addEventListener('click', function () { openRoute(rt); });
      li.appendChild(open);
      // ⋯: the rest, as a short list inside the card
      var menu = el('div', 'walkplan__route-menu');
      menu.setAttribute('role', 'menu');
      function act(label, cls, fn) {
        var b = el('button', cls || '', label);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        b.addEventListener('click', function () { fn(b); });
        menu.appendChild(b);
      }
      act('Post to feed', '', function () { postToFeed(rt, 'route'); });
      act('Plan with friends', '', function () {   // a group map that starts with this route's stops
        groupNew = { title: rt.title, picks: [], stops: rt.stops.map(function (x) { return { slug: x.slug, name: x.name }; }) };
        mineView = 'groups';
        paintMineView();
      });
      act('Google & Apple Maps', '', function () { transfer = { kind: 'route', id: rt.id, title: rt.title }; paintMineView(); });
      act('Edit', '', function () { building = { id: rt.id, title: rt.title, picks: rt.stops.map(function (x) { return { slug: x.slug, name: x.name }; }) }; paintMineView(); });
      act('Delete', 'is-danger', function () {
        if (!window.confirm('Delete “' + rt.title + '”?')) return;
        routeApi('DELETE', '/api/my-routes/' + encodeURIComponent(rt.id)).then(function () {
          myRoutes = myRoutes.filter(function (x) { return x.id !== rt.id; });
          paintRoutes();
        });
      });
      li.appendChild(menu);
      mineList.appendChild(li);
    });
    if (canBuild) mineFoot.appendChild(buildButton());
  }
  function openRoute(rt) {
    setMine(false);
    msg.hidden = true;
    var q = new URLSearchParams({ s: rt.stops.map(function (x) { return x.slug; }).join(','), t: rt.title });
    if (showLinked(q)) {
      try { history.replaceState(null, '', HOME + '?' + q.toString()); } catch (e) {}
      say(rt.title + ' · ' + rt.stops.length + ' stops. Tap Start to walk it.', true);
    }
  }

  // A search box for adding places: the directory first, Google for anything it doesn't have
  // (those are imported as listings by /api/place-import, then added like any other place).
  // opts.picked(p): already in?  opts.full(): no room left?  opts.add({slug, name, category}): a promise of true when added.
  function placeSearch(opts) {
    var findLi = el('li', 'walkplan__build-find');
    var find = el('input', 'walkplan__build-search');
    find.type = 'search';
    find.placeholder = 'Search any place to add it';
    find.setAttribute('aria-label', 'Search the directory');
    find.autocomplete = 'off';
    var found = el('ul', 'walkplan__build-results');
    findLi.appendChild(find);
    findLi.appendChild(found);
    var findTimer = null, findSeq = 0;
    find.addEventListener('input', function () {
      clearTimeout(findTimer);
      var q = find.value.trim();
      if (q.length < 2) { found.innerHTML = ''; return; }
      findTimer = setTimeout(function () {
        var seq = ++findSeq, c = (view && view.center) || START.center;
        found.innerHTML = '';
        found.appendChild(el('li', 'walkplan__build-hint', 'Searching…'));
        fetch('/api/place-search?' + new URLSearchParams({ q: q, lat: c[1].toFixed(5), lng: c[0].toFixed(5) }).toString(),
              { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (seq !== findSeq) return;   // a newer search is on its way
            found.innerHTML = '';
            var list = (d && d.places) || [];
            if (!list.length) { found.appendChild(el('li', 'walkplan__build-hint', 'No places found for “' + q + '”.')); return; }
            list.forEach(function (p) {
              var picked = opts.picked(p);
              var li = el('li', 'walkplan__build-hit');
              var txt = el('span', 'walkplan__mine-body');
              var nm = el('span', 'walkplan__mine-name', p.name);
              if (p.google) nm.appendChild(el('span', 'walkplan__build-new', 'New'));   // from Google: becomes a listing when added
              txt.appendChild(nm);
              txt.appendChild(el('span', 'walkplan__mine-meta', [p.category, p.address].filter(Boolean).join(' · ')));
              li.appendChild(txt);
              var add = el('button', '', picked ? 'Added' : '+ Add');
              add.type = 'button';
              add.disabled = picked || opts.full();
              function failed(text) { add.disabled = false; add.textContent = '+ Add'; mineNote.textContent = text; }
              add.addEventListener('click', function () {
                add.disabled = true;
                add.textContent = 'Adding…';
                if (p.slug) {
                  opts.add({ slug: p.slug, name: p.name, category: p.category || '' }).then(function (ok) { if (!ok) failed('Couldn’t add that place. Try again.'); });
                  return;
                }
                fetch('/api/place-import', { method: 'POST', credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
                  body: JSON.stringify({ placeId: p.placeId }) })
                  .then(function (r) { return r.json().catch(function () { return {}; }); })
                  .then(function (d) {
                    if (!d.ok || !d.place) { failed(d.error || 'Couldn’t add that place. Try again.'); return; }
                    opts.add({ slug: d.place.slug, name: d.place.name || p.name, category: d.place.category || p.category || '' })
                      .then(function (ok) { if (!ok) failed('Couldn’t add that place. Try again.'); });
                  })
                  .catch(function () { failed('Couldn’t reach the server. Try again.'); });
              });
              li.appendChild(add);
              found.appendChild(li);
            });
          })
          .catch(function () { if (seq === findSeq) { found.innerHTML = ''; found.appendChild(el('li', 'walkplan__build-hint', 'Couldn’t search right now.')); } });
      }, 300);
    });
    return findLi;
  }

  // ── The little map in the route builder and group maps ──────────────
  // A blank map where you are (or where the big map is) that fills in as stops are added: each new
  // place drops in as a numbered pin, joined in walking order (the map's mansfield:pins). It stays
  // loaded while you switch between routes and maps, so it never flickers.
  var miniBox = document.getElementById('walkplan-mine-map'), miniFrame = null, miniReady = false, miniStops = [], miniHint = null;
  var miniCoords = {};   // slug -> {lat, lng} or null, from /api/places-at
  function miniSend() {
    if (!miniFrame || !miniReady) return;
    var pins = miniStops.map(function (st) {
      var c = miniCoords[st.slug];
      return c ? { lat: c.lat, lng: c.lng, name: st.name || c.name } : null;
    }).filter(Boolean);
    try { miniFrame.contentWindow.postMessage({ type: 'mansfield:pins', pins: pins }, origin); } catch (e) {}
    if (miniHint) miniHint.hidden = pins.length > 0;
  }
  function miniShow(stops) {
    if (!miniBox || !origin) return;
    miniStops = (stops || []).filter(function (st) { return st && st.slug; });
    miniBox.hidden = false;
    if (!miniFrame) {
      var c = here ? [here.lng, here.lat] : ((view && view.center) || START.center);
      miniFrame = el('iframe', 'walkplan__mine-frame');
      miniFrame.title = 'Map of the stops';
      miniFrame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      miniFrame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      miniFrame.addEventListener('load', function () { miniReady = true; miniSend(); setTimeout(miniSend, 900); setTimeout(miniSend, 2500); });
      miniFrame.src = directory + '/embed/explore?' + new URLSearchParams({ lng: c[0].toFixed(5), lat: c[1].toFixed(5), z: '14',
        style: 'mansfield', mode: 'story', t: 'Your map' }).toString();
      miniBox.appendChild(miniFrame);
      miniHint = el('p', 'walkplan__mine-hint', 'Add a place and it drops onto the map');
      miniBox.appendChild(miniHint);
    }
    var need = miniStops.map(function (st) { return st.slug; }).filter(function (sl) { return !(sl in miniCoords); });
    if (need.length) {
      fetch('/api/places-at?s=' + encodeURIComponent(need.join(',')), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          var got = (d && d.places) || {};
          need.forEach(function (sl) { miniCoords[sl] = got[sl] || null; });
          miniSend();
        })
        .catch(function () {});
    }
    miniSend();
  }
  function miniHide() { if (miniBox) miniBox.hidden = true; }

  // ── The route builder: name it, tap places in the order to visit them ──
  function paintBuilder() {
    var places = routablePlaces();
    // Editing a route with stops that aren't in this city's list: keep them in.
    // Places added from the search (or kept from an edited route) that aren't saved favourites.
    building.picks.forEach(function (pk) {
      if (!places.some(function (p) { return p.slug === pk.slug; })) places.push({ slug: pk.slug, name: pk.name, category: pk.category || '', photo: '' });
    });
    mineTitle.textContent = building.id ? 'Edit route' : 'Build a route';
    mineNote.innerHTML = 'Tap places <b>in the order you want to visit them</b>, or search for any place, anywhere. Tap again to take one out.';
    mineList.innerHTML = '';
    mineStops.innerHTML = '';
    miniShow(building.picks);   // the little map: pins drop in as you pick
    mineFoot.innerHTML = '';
    var name = el('input', 'walkplan__build-name');
    name.type = 'text';
    name.maxLength = 60;
    name.placeholder = 'Name it, e.g. Date night';
    name.value = building.title;
    name.setAttribute('aria-label', 'Route name');
    var save = el('button', 'walkplan__acct-btn', building.id ? 'Save changes' : 'Save route');
    save.type = 'button';
    function ready() { save.disabled = !(name.value.trim() && building.picks.length >= 2); }
    name.addEventListener('input', function () { building.title = name.value; ready(); });
    var nameLi = el('li', '');
    nameLi.appendChild(name);
    mineList.appendChild(nameLi);
    // Search the whole directory (and Google, via the directory) to add a place that isn't saved yet.
    mineList.appendChild(placeSearch({
      picked: function (p) { return building.picks.some(function (x) { return (p.slug && x.slug === p.slug) || (p.placeId && x.placeId === p.placeId); }); },
      full: function () { return building.picks.length >= 15; },
      add: function (place) {
        if (!building.picks.some(function (x) { return x.slug === place.slug; })) building.picks.push(place);
        paintBuilder();
        return Promise.resolve(true);
      }
    }));
    places.forEach(function (p) {
      var at = building.picks.map(function (x) { return x.slug; }).indexOf(p.slug);
      var li = el('li', 'walkplan__mine-item is-pick' + (at >= 0 ? ' is-picked' : ''));
      li.setAttribute('role', 'button');
      li.tabIndex = 0;
      li.appendChild(el('span', 'walkplan__mine-rank' + (at >= 0 ? '' : ' is-dot'), at >= 0 ? String(at + 1) : '+'));
      var th = el('span', 'walkplan__mine-thumb');
      if (p.photo) th.style.backgroundImage = 'url("' + String(p.photo).replace(/["\\]/g, '') + '")';
      li.appendChild(th);
      var body = el('span', 'walkplan__mine-body');
      body.appendChild(el('span', 'walkplan__mine-name', p.name));
      if (p.category) body.appendChild(el('span', 'walkplan__mine-meta', p.category));
      li.appendChild(body);
      function toggle() {
        var i = building.picks.map(function (x) { return x.slug; }).indexOf(p.slug);
        if (i >= 0) building.picks.splice(i, 1);
        else if (building.picks.length < 15) building.picks.push({ slug: p.slug, name: p.name });
        paintBuilder();
      }
      li.addEventListener('click', toggle);
      li.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      mineStops.appendChild(li);
    });

    save.addEventListener('click', function () {
      save.disabled = true;
      routeApi('POST', '/api/my-routes', { id: building.id || undefined, title: name.value, stops: building.picks }).then(function (res) {
        if (!res.ok) { mineNote.textContent = (res.d && res.d.error) || 'Couldn’t save the route. Please try again.'; ready(); return; }
        building = null;
        myRoutes = null;
        mineView = 'routes';
        paintMineView();
      }, function () { mineNote.textContent = 'Couldn’t reach the server. Please try again.'; ready(); });
    });
    var cancel = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', function () { building = null; paintMineView(); });
    mineFoot.appendChild(save);
    mineFoot.appendChild(cancel);
    ready();
  }
  // ── With friends: group maps planned together (group_maps.py) ─────────
  // A list of your maps; a form to start one and pick who's coming; and the map itself,
  // where everyone on it can rename it, add friends, and add, remove and reorder stops.
  // Every change saves straight away; while a map is open the page checks for the others'
  // changes every few seconds.
  var groupMaps = null;      // [{id, title, rev, owner, members, stops}] once loaded
  var group = null;          // the open map
  var groupNew = null;       // the "start a map" form: {title, picks: [handles], stops: [{slug, name}]}
  var groupFriends = null;   // your friends (for picking who's coming, and the circles on the Friends tab), once loaded
  var groupIncoming = 0;     // friend requests waiting for you
  var groupPicker = false;   // the open map's "add friends" list is showing
  var groupPoll = null;
  var AV_COLORS = ['#9fe0bd', '#f6c89f', '#b9c8f7', '#f3b2c4', '#c9e59b', '#f1dd8c', '#a9e1e8', '#d6bff2'];
  function avatar(p, cls) {
    var n = 0, h = String(p.handle || p.name || '');
    for (var i = 0; i < h.length; i++) n = (n * 31 + h.charCodeAt(i)) >>> 0;
    var a = el('span', 'walkplan__gm-av' + (cls ? ' ' + cls : ''), p.initial || '?');
    a.style.background = AV_COLORS[n % AV_COLORS.length];
    if (p.avatar && /^(https:\/\/|\/)/.test(p.avatar)) {   // a profile photo, when people have one: initials stay underneath until it loads
      var img = el('img', 'walkplan__gm-photo');
      img.src = p.avatar; img.alt = ''; img.loading = 'lazy';
      img.addEventListener('error', function () { img.remove(); });
      a.appendChild(img);
    }
    return a;
  }
  function firstName(p) { return p.me ? 'You' : String(p.name || '').split(' ')[0]; }
  function whoLine(members) {
    var names = members.map(firstName);
    if (names.length <= 3) return names.join(', ').replace(/, ([^,]*)$/, ' and $1');
    return names.slice(0, 2).join(', ') + ' and ' + (names.length - 2) + ' more';
  }
  function loadFriends(then) {
    if (groupFriends) { then(); return; }
    fetch('/api/friends', { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) { groupFriends = (d && d.friends) || []; groupIncoming = ((d && d.incoming) || []).length; then(); })
      .catch(function () { groupFriends = []; then(); });
  }
  function signInFirst(text) {
    mineNote.innerHTML = text;
    var a = el('a', 'walkplan__acct-btn', 'Sign in to start');
    a.href = '/account/login?next=' + encodeURIComponent('/walk?group=new');
    mineFoot.appendChild(a);
  }
  function stopGroupPoll() { clearInterval(groupPoll); groupPoll = null; }
  function startGroupPoll() {
    stopGroupPoll();
    groupPoll = setInterval(function () {
      if (!group || !root.classList.contains('mine-open')) { stopGroupPoll(); return; }
      var a = document.activeElement;
      if (a && mine.contains(a) && a.tagName === 'INPUT') return;   // typing: don't redraw under them
      var id = group.id;
      fetch('/api/group-maps/' + encodeURIComponent(id) + '?rev=' + group.rev, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
        .then(function (res) {
          if (!group || group.id !== id) return;
          if (res.status === 404) { group = null; groupMaps = null; paintMineView(); mineNote.textContent = 'That map was deleted, or you were taken off it.'; return; }
          if (res.d && res.d.map) { group = res.d.map; paintGroup(); }
        })
        .catch(function () {});
    }, 6000);
  }
  // One change to the open map; the reply is the map as it now stands.
  function groupChange(method, path, body) {
    var id = group.id;
    return routeApi(method, '/api/group-maps/' + encodeURIComponent(id) + path, body).then(function (res) {
      if (res.d && res.d.verify) return false;   // the verify-your-email card is showing (base.html)
      if (res.status === 404 || (!res.ok && res.d && /isn’t there any more/.test(res.d.error || ''))) {
        group = null; groupMaps = null; paintMineView();
        mineNote.textContent = (res.d && res.d.error) || 'That map isn’t there any more.';
        return false;
      }
      if (!res.ok) { mineNote.textContent = (res.d && res.d.error) || 'Couldn’t save that. Try again.'; return false; }
      if (res.d.map && group && group.id === id) { group = res.d.map; paintGroup(); }
      if (res.d.warning) mineNote.textContent = res.d.warning;
      return true;
    }, function () { mineNote.textContent = 'Couldn’t reach the server. Try again.'; return false; });
  }
  function openGroup(id) {
    group = null;
    groupNew = null;
    mineView = 'groups';
    mineNote.textContent = 'Opening the map…';
    fetch('/api/group-maps/' + encodeURIComponent(id), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.map) { groupMaps = null; paintMineView(); mineNote.textContent = (d && d.error) || 'Couldn’t open that map.'; return; }
        group = d.map; groupPicker = false; paintMineView();
      })
      .catch(function () { mineNote.textContent = 'Couldn’t reach the server. Try again.'; });
  }
  function showGroupOnMap(g) {
    openRoute({ title: g.title, stops: g.stops });
  }

  // The list of your group maps
  function paintGroups() {
    mineTitle.textContent = 'With friends';
    mineList.innerHTML = '';
    mineFoot.innerHTML = '';
    if (!READER.signedIn) { signInFirst('Plan an outing <b>together</b>: add friends to a map and everyone can add stops.'); return; }
    if (groupMaps === null) {
      mineNote.textContent = 'Loading your group maps…';
      fetch('/api/group-maps', { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (d) { groupMaps = (d && d.maps) || []; if (mineView === 'groups' && !group && !groupNew && !building) paintGroups(); })
        .catch(function () { mineNote.textContent = 'Couldn’t load your group maps. Check your connection and try again.'; });
      return;
    }
    mineNote.innerHTML = groupMaps.length ? '' : 'Plan an outing <b>together</b>: start a map, add friends, and everyone can add, remove and reorder stops.';
    // Your friends: a circle each (photo or initial) with their name. Tap one to start a map with them.
    var frLi = el('li', 'walkplan__fr');
    var frHead = el('p', 'walkplan__gm-label', 'Your friends');
    frLi.appendChild(frHead);
    var grid = el('div', 'walkplan__fr-grid');
    frLi.appendChild(grid);
    mineList.appendChild(frLi);
    function addTile(label, sub, href, onClick) {
      var t = el(href ? 'a' : 'button', 'walkplan__fr-tile is-add');
      if (href) t.href = href; else { t.type = 'button'; t.addEventListener('click', onClick); }
      t.appendChild(el('span', 'walkplan__gm-av walkplan__fr-plus', label));
      t.appendChild(el('span', 'walkplan__fr-name', sub));
      return t;
    }
    loadFriends(function () {
      if (mineView !== 'groups' || group || groupNew || building) return;
      grid.innerHTML = '';
      if (groupIncoming) frHead.appendChild(el('a', 'walkplan__fr-req', groupIncoming + ' request' + (groupIncoming === 1 ? '' : 's'))).href = '/account/friends';
      groupFriends.forEach(function (p) {
        var t = el('button', 'walkplan__fr-tile');
        t.type = 'button';
        t.setAttribute('aria-label', 'Plan with ' + p.name);
        t.appendChild(avatar(p, 'walkplan__fr-av'));
        t.appendChild(el('span', 'walkplan__fr-name', p.name));
        t.addEventListener('click', function () { groupNew = { title: '', picks: [p.handle], stops: [] }; paintMineView(); });
        grid.appendChild(t);
      });
      grid.appendChild(addTile('+', groupFriends.length ? 'Add' : 'Find friends', '/account/friends'));
    });
    groupMaps.forEach(function (g) {
      var li = el('li', 'walkplan__route');
      li.appendChild(el('p', 'walkplan__route-title', g.title));
      var who = el('div', 'walkplan__gm-who');
      var stack = el('span', 'walkplan__gm-stack');
      g.members.slice(0, 5).forEach(function (p) { stack.appendChild(avatar(p, 'is-small')); });
      who.appendChild(stack);
      who.appendChild(el('span', '', whoLine(g.members)));
      li.appendChild(who);
      li.appendChild(el('p', 'walkplan__route-stops', g.stops.length ? g.stops.length + ' stop' + (g.stops.length === 1 ? '' : 's') + ' · ' +
        g.stops.map(function (x) { return x.name; }).join(' → ') : 'No stops yet'));
      var acts = el('div', 'walkplan__route-actions');
      var open = el('button', 'is-primary', 'Open');
      open.type = 'button';
      open.addEventListener('click', function () { group = g; groupPicker = false; paintMineView(); });
      acts.appendChild(open);
      if (g.stops.length >= 2) {
        var show = el('button', '', 'Show on map');
        show.type = 'button';
        show.addEventListener('click', function () { showGroupOnMap(g); });
        acts.appendChild(show);
      }
      li.appendChild(acts);
      mineList.appendChild(li);
    });
    var start = el('button', 'walkplan__acct-btn', '+ Plan with friends');
    start.type = 'button';
    start.addEventListener('click', function () { groupNew = { title: '', picks: [], stops: [] }; paintMineView(); });
    mineFoot.appendChild(start);
    var find = el('a', 'walkplan__acct-btn walkplan__acct-btn--ghost', 'Find friends');
    find.href = '/account/friends';
    mineFoot.appendChild(find);
  }

  // Starting a map: name it and pick who's coming
  function paintGroupNew() {
    mineTitle.textContent = 'Plan with friends';
    mineList.innerHTML = '';
    mineFoot.innerHTML = '';
    if (!READER.signedIn) { signInFirst('Plan an outing <b>together</b>: add friends to a map and everyone can add stops.'); return; }
    mineNote.innerHTML = 'Name your outing and pick <b>who’s coming</b>. Everyone you add can add and change stops.';
    var name = el('input', 'walkplan__build-name');
    name.type = 'text';
    name.maxLength = 60;
    name.placeholder = 'Name it, e.g. Saturday with the crew';
    name.value = groupNew.title;
    name.setAttribute('aria-label', 'Map name');
    var nameLi = el('li', '');
    nameLi.appendChild(name);
    mineList.appendChild(nameLi);
    if (groupNew.stops.length) {
      mineList.appendChild(el('li', 'walkplan__build-hint', 'Starts with ' + groupNew.stops.length + ' stops: ' +
        groupNew.stops.map(function (x) { return x.name; }).join(' → ')));
    }
    var go = el('button', 'walkplan__acct-btn', 'Start the map');
    go.type = 'button';
    function ready() { go.disabled = !name.value.trim(); }
    name.addEventListener('input', function () { groupNew.title = name.value; ready(); });
    var whoLi = el('li', 'walkplan__gm-pick');
    whoLi.appendChild(el('p', 'walkplan__gm-label', 'Who’s coming?'));
    var chips = el('div', 'walkplan__gm-chips');
    whoLi.appendChild(chips);
    mineList.appendChild(whoLi);
    loadFriends(function () {
      if (!groupNew) return;
      chips.innerHTML = '';
      if (!groupFriends.length) {
        var none = el('p', 'walkplan__build-hint', 'No friends yet. Start the map now and add them later, or ');
        var a = el('a', '', 'find friends');
        a.href = '/account/friends';
        none.appendChild(a);
        none.appendChild(document.createTextNode(' first.'));
        chips.appendChild(none);
        return;
      }
      groupFriends.forEach(function (p) {
        var on = groupNew.picks.indexOf(p.handle) >= 0;
        var b = el('button', 'walkplan__gm-chip');
        b.type = 'button';
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.appendChild(avatar(p, 'is-small'));
        b.appendChild(document.createTextNode(p.name));
        b.addEventListener('click', function () {
          var i = groupNew.picks.indexOf(p.handle);
          if (i >= 0) groupNew.picks.splice(i, 1); else groupNew.picks.push(p.handle);
          b.setAttribute('aria-pressed', i >= 0 ? 'false' : 'true');
        });
        chips.appendChild(b);
      });
    });
    go.addEventListener('click', function () {
      go.disabled = true;
      routeApi('POST', '/api/group-maps', { title: name.value, members: groupNew.picks, stops: groupNew.stops }).then(function (res) {
        if (res.d && res.d.verify) { ready(); return; }
        if (!res.ok || !res.d.map) { mineNote.textContent = (res.d && res.d.error) || 'Couldn’t start the map. Try again.'; ready(); return; }
        groupNew = null;
        groupMaps = null;
        group = res.d.map;
        groupPicker = false;
        paintMineView();
        if (res.d.warning) mineNote.textContent = res.d.warning;
      }, function () { mineNote.textContent = 'Couldn’t reach the server. Try again.'; ready(); });
    });
    var cancel = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', function () { groupNew = null; paintMineView(); });
    mineFoot.appendChild(go);
    mineFoot.appendChild(cancel);
    ready();
  }

  // One open map: everyone on it can change it
  function paintGroup() {
    var g = group;
    mineTitle.textContent = 'With friends';
    mineList.innerHTML = '';
    mineStops.innerHTML = '';
    miniShow(g.stops);   // the little map: everyone's stops, pinned as they're added
    mineFoot.innerHTML = '';
    mineNote.innerHTML = 'Everyone on this map can add, remove and reorder stops. <b>Changes save for everyone.</b>';
    // Name: saves when you leave the box
    var name = el('input', 'walkplan__build-name');
    name.type = 'text';
    name.maxLength = 60;
    name.value = g.title;
    name.setAttribute('aria-label', 'Map name');
    name.addEventListener('change', function () {
      var t = name.value.trim();
      if (!t) { name.value = g.title; return; }
      if (t !== g.title) groupChange('POST', '', { title: t });
    });
    name.addEventListener('keydown', function (e) { if (e.key === 'Enter') name.blur(); });
    var nameLi = el('li', '');
    nameLi.appendChild(name);
    mineList.appendChild(nameLi);
    // Who's on it
    var peopleLi = el('li', 'walkplan__gm-pick');
    var chips = el('div', 'walkplan__gm-chips');
    g.members.forEach(function (p) {
      var c = el('span', 'walkplan__gm-chip is-member');
      c.appendChild(avatar(p, 'is-small'));
      c.appendChild(document.createTextNode(firstName(p) + (p.owner ? ' · started it' : '')));
      if (g.owner && !p.me) {
        var x = el('button', 'walkplan__gm-x', '×');
        x.type = 'button';
        x.setAttribute('aria-label', 'Take ' + p.name + ' off this map');
        x.addEventListener('click', function () {
          if (!window.confirm('Take ' + p.name + ' off “' + g.title + '”?')) return;
          groupChange('DELETE', '/members/' + encodeURIComponent(p.handle));
        });
        c.appendChild(x);
      }
      chips.appendChild(c);
    });
    var addPeople = el('button', 'walkplan__gm-chip is-add', groupPicker ? 'Done' : '+ Add friends');
    addPeople.type = 'button';
    addPeople.addEventListener('click', function () { groupPicker = !groupPicker; loadFriends(paintGroup); });
    chips.appendChild(addPeople);
    peopleLi.appendChild(chips);
    if (groupPicker && groupFriends) {
      var onMap = g.members.map(function (p) { return p.handle; });
      var left = groupFriends.filter(function (p) { return onMap.indexOf(p.handle) < 0; });
      var pick = el('div', 'walkplan__gm-chips walkplan__gm-more');
      if (!left.length) {
        var none = el('p', 'walkplan__build-hint', groupFriends.length ? 'All your friends are on this map. ' : 'No friends yet. ');
        var a = el('a', '', 'Find friends');
        a.href = '/account/friends';
        none.appendChild(a);
        pick.appendChild(none);
      }
      left.forEach(function (p) {
        var b = el('button', 'walkplan__gm-chip');
        b.type = 'button';
        b.appendChild(avatar(p, 'is-small'));
        b.appendChild(document.createTextNode('+ ' + p.name));
        b.addEventListener('click', function () { b.disabled = true; groupChange('POST', '/members', { handles: [p.handle] }); });
        pick.appendChild(b);
      });
      peopleLi.appendChild(pick);
    }
    mineList.appendChild(peopleLi);
    // Adding stops
    mineList.appendChild(placeSearch({
      picked: function (p) { return g.stops.some(function (x) { return p.slug && x.slug === p.slug; }); },
      full: function () { return g.stops.length >= 15; },
      add: function (place) { return groupChange('POST', '/stops', place); }
    }));
    // The stops, in order
    if (!g.stops.length) mineStops.appendChild(el('li', 'walkplan__mine-empty walkplan__mine-empty--map', 'No stops yet. Search above and each place drops onto the map.'));
    g.stops.forEach(function (st, i) {
      var li = el('li', 'walkplan__mine-item');
      li.appendChild(el('span', 'walkplan__mine-rank', String(i + 1)));
      var body = el('span', 'walkplan__mine-body');
      body.appendChild(el('span', 'walkplan__mine-name', st.name));
      body.appendChild(el('span', 'walkplan__mine-meta', (st.category ? st.category + ' · ' : '') + 'Added by ' + st.by));
      li.appendChild(body);
      var mv = el('span', 'walkplan__mine-move');
      var up = el('button', '', '▲'), down = el('button', '', '▼');
      up.type = down.type = 'button';
      up.setAttribute('aria-label', 'Move ' + st.name + ' up');
      down.setAttribute('aria-label', 'Move ' + st.name + ' down');
      up.disabled = i === 0;
      down.disabled = i === g.stops.length - 1;
      function move(step) {
        var slugs = g.stops.map(function (x) { return x.slug; }), j = i + step;
        var t = slugs[i]; slugs[i] = slugs[j]; slugs[j] = t;
        var s2 = g.stops.slice(); var t2 = s2[i]; s2[i] = s2[j]; s2[j] = t2;
        g.stops = s2; paintGroup();   // move it now; the reply has the order as everyone sees it
        groupChange('POST', '/order', { slugs: slugs });
      }
      up.addEventListener('click', function () { move(-1); });
      down.addEventListener('click', function () { move(1); });
      mv.appendChild(up); mv.appendChild(down);
      li.appendChild(mv);
      var rm = el('button', 'walkplan__gm-rm', '×');
      rm.type = 'button';
      rm.setAttribute('aria-label', 'Take ' + st.name + ' out');
      rm.addEventListener('click', function () { rm.disabled = true; groupChange('DELETE', '/stops/' + encodeURIComponent(st.slug)); });
      li.appendChild(rm);
      mineStops.appendChild(li);
    });
    // Actions
    if (g.stops.length >= 2) {
      var show = el('button', 'walkplan__acct-btn', 'Show on map');
      show.type = 'button';
      show.addEventListener('click', function () { showGroupOnMap(g); });
      mineFoot.appendChild(show);
      var share = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost', 'Share as a link');
      share.type = 'button';
      share.addEventListener('click', function () { shareList(g.title, g.stops, share); });
      mineFoot.appendChild(share);
    }
    var row = el('div', 'walkplan__gm-row');
    var back = el('button', 'walkplan__acct-btn walkplan__acct-btn--ghost', '← All maps');
    back.type = 'button';
    back.addEventListener('click', function () { group = null; groupMaps = null; paintMineView(); });
    row.appendChild(back);
    var bye = el('button', 'walkplan__acct-btn walkplan__acct-btn--out', g.owner ? 'Delete' : 'Leave');
    bye.type = 'button';
    bye.addEventListener('click', function () {
      var ask = g.owner ? 'Delete “' + g.title + '” for everyone on it?' : 'Leave “' + g.title + '”? You can be added again later.';
      if (!window.confirm(ask)) return;
      var me = g.members.filter(function (p) { return p.me; })[0];
      var req = g.owner ? routeApi('DELETE', '/api/group-maps/' + encodeURIComponent(g.id))
                        : routeApi('DELETE', '/api/group-maps/' + encodeURIComponent(g.id) + '/members/' + encodeURIComponent(me ? me.handle : ''));
      req.then(function (res) {
        if (!res.ok) { mineNote.textContent = (res.d && res.d.error) || 'Couldn’t do that. Try again.'; return; }
        group = null; groupMaps = null; paintMineView();
      });
    });
    row.appendChild(bye);
    mineFoot.appendChild(row);
    startGroupPoll();
  }

  // Peanut-free: the curator ate peanut-free there (set in the directory's /admin/my-place).
  var EAT_GROUPS = ['food', 'coffee', 'bars', 'wine', 'rooftops'];   // where a peanut allergy matters
  var PEANUT_ICON = '<circle cx="12" cy="12" r="10.3"/><g transform="rotate(45 12 12) translate(12 12) scale(0.68) translate(-12 -12)" stroke-width="2.79"><path d="M9.89 12A4.7 4.7 0 1 1 14.11 12A4.7 4.7 0 1 1 9.89 12Z"/><path d="M10.3 6.2l3.4 1.6M10.3 8.4l3.4 1.6M10.3 14l3.4 1.6M10.3 16.2l3.4 1.6" stroke-width="1.06"/></g><path d="M4.8 4.8l14.4 14.4"/>';
  function peanutMark(text) {
    var m = el('span', 'pfmark');
    m.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + PEANUT_ICON + '</svg>';   // fixed icon, never place data
    m.appendChild(el('span', '', text || 'Peanut-free'));
    m.title = 'Peanut-free options: Danny ate peanut-free here';
    return m;
  }
  function viewListing(p) {
    if (window.innerWidth >= 900 && root.classList.contains('mine-open')) {
      // Laptops: the listing opens as the map's side card on the left, and the list stays open on the right.
      // The card's × closes it; the list is still there.
      mineBackFromView = false;
      sendInsets();
      post({ type: 'mansfield:show-listing', listing: p.slug, name: p.name || '', category: p.category || '',
             lat: p.lat, lng: p.lng, half: true });
      return;
    }
    mineBackFromView = true;
    setMine(false);
    post({ type: 'mansfield:show-listing', listing: p.slug, name: p.name || '', category: p.category || '',
           lat: p.lat, lng: p.lng, back: 'Back to my places' });
  }
  function walkTo(p) {
    setMine(false);
    msg.hidden = true;
    var q = new URLSearchParams({ go: p.slug, t: p.name });
    if (showLinked(q)) { try { history.replaceState(null, '', HOME + '?' + q.toString()); } catch (e) {} }
  }
  function moveMine(i, step) {
    var places = mineData.places, j = i + step;
    if (j < 0 || j >= places.length) return;
    var t = places[i]; places[i] = places[j]; places[j] = t;
    paintMine();
    clearTimeout(mineSaveTimer);
    mineSaveTimer = setTimeout(function () {
      fetch('/api/my-places/order', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
        body: JSON.stringify({ keys: places.map(function (p) { return p.key; }) }) }).catch(function () {});
    }, 400);
  }
  function shareMine(list, btn) {
    var who = (mineData.name || 'My').split(' ')[0];
    shareList((who === 'My' ? 'My' : who + '’s') + ' top ' + list.length + (mineData.city ? ' in ' + mineData.city : ''), list, btn);
  }
  // A short link (/w/...) that opens these places on the map in this order, then the share sheet.
  function shareList(title, list, btn, tell) {
    shareVia('/api/walk-share', { title: title, stops: list.map(function (p) { return { slug: p.slug, name: p.name }; }) }, title, btn, tell);
  }
  // Make a short link (path answers {ok, url}) and open the share sheet with it (or copy it).
  function shareVia(path, body, title, btn, tell) {
    tell = tell || function (t, html) { if (html) mineNote.innerHTML = t; else mineNote.textContent = t; };
    btn.disabled = true;
    fetch(path, { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
      body: JSON.stringify(body) })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        btn.disabled = false;
        if (!d || !d.ok || !d.url) { tell('Couldn’t make a link right now. Please try again.'); return; }
        var url = (window.SITE_URL || window.location.origin) + d.url;
        if (window.MansfieldNative && window.MansfieldNative.share && window.MansfieldNative.share(url, title)) return;
        if (navigator.share) { navigator.share({ title: title, url: url }).catch(function () {}); return; }
        try {
          navigator.clipboard.writeText(url).then(function () { tell('<b>Link copied.</b> Paste it anywhere to share your list.', true); },
                                                  function () { tell(url); });
        } catch (e) { tell(url); }
      })
      .catch(function () { btn.disabled = false; tell('Couldn’t make a link right now. Please try again.'); });
  }
  if (mine) {
    var minePullX = null;
    minePull.addEventListener('click', function () { setMine(true); });
    minePull.addEventListener('touchstart', function (e) { minePullX = e.touches[0].clientX; }, { passive: true });
    minePull.addEventListener('touchmove', function (e) {
      if (minePullX !== null && minePullX - e.touches[0].clientX > 24) { minePullX = null; setMine(true); }
    }, { passive: true });
    mine.querySelector('.walkplan__drawer-close').addEventListener('click', function () { setMine(false); });
    // "Build a route" in the drawer's From walkers slide: open My places on My routes.
    Array.prototype.forEach.call(document.querySelectorAll('[data-open-routes]'), function (b) {
      b.addEventListener('click', function () { setDrawer(false); mineView = 'routes'; setMine(true); });
    });
    if (mineTabs) Array.prototype.forEach.call(mineTabs.querySelectorAll('[data-mine-view]'), function (b) {
      b.addEventListener('click', function () { mineView = b.getAttribute('data-mine-view'); if (mineView === 'groups') { groupMaps = null; groupFriends = null; } paintMineView(); });
    });
    // The pills along the top of the map (they replaced the Saved tab on the right edge): each opens the panel on its view.
    var navBar = document.getElementById('walkplan-nav');
    if (navBar) Array.prototype.forEach.call(navBar.querySelectorAll('[data-nav-view]'), function (b) {
      b.addEventListener('click', function () {
        mineView = b.getAttribute('data-nav-view');
        if (mineView === 'groups') { groupMaps = null; groupFriends = null; }
        if (root.classList.contains('mine-open')) paintMineView(); else setMine(true);
      });
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') setMine(false); });
  }

  // ── Account (a tab in Saved; it used to be a panel behind a button in the top pill) ──
  // Invite friends: the phone's share sheet with your invite page (/u/<handle>, friends.py)
  // when you're signed in, or a link to the walk map when you're not.
  var inviteBtn = document.querySelector('#walkplan-mine-acct [data-invite]');
  if (inviteBtn) {
    inviteBtn.addEventListener('click', function () {
      var handle = this.getAttribute('data-invite') || '';
      var url = window.location.origin + (handle ? '/u/' + encodeURIComponent(handle) : '/walk');
      var text = handle ? 'Add me on LocalLane and let’s plan a walk together' : 'Plan walks around Vienna with me on LocalLane';
      if (window.MansfieldNative && window.MansfieldNative.share && window.MansfieldNative.share(url, text)) return;
      if (navigator.share) { navigator.share({ title: text, text: text, url: url }).catch(function () {}); return; }
      try {
        navigator.clipboard.writeText(text + ' ' + url).then(function () { say('Invite link copied. Paste it to a friend.', false); },
                                                            function () { say(url, false, true); });
      } catch (e) { say(url, false, true); }
    });
  }

  // ── "This week" drawer: a tab on the left edge with the week's walks and stories ──
  // Tap the tab (or pull it to the right) to open; only the × closes it (swiping the
  // idea pills or tapping beside it doesn't).
  // The tab stays on the map until "Draw area" is tapped, and comes back with the
  // next walk, "New walk", or when the drawn area is removed.
  var pull = document.getElementById('walkplan-pull');
  var drawer = document.getElementById('walkplan-drawer');
  function setDrawer(open) {
    open = false;   // News lives in the card now (#lsheet-news): the old drawer never opens
    if (!drawer) return;
    if (open && typeof setMine === 'function') setMine(false);
    root.classList.toggle('drawer-open', open);
    drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
    pull.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function hideTab() {
    root.classList.add('map-used');
    setDrawer(false);
    setMine(false);
    sendInsets();
  }
  function showTab() { root.classList.remove('map-used'); sendInsets(); }
  // News and Saved stay tucked away until you tap the map once; they then stay until you
  // move the map yourself (they go when the map comes to rest), so the map is clear while you look around.
  function setTabsOn(on) {
    if (HOTEL) on = true;   // a hotel guide always shows its Guide tab
    if (on === root.classList.contains('tabs-on')) return;
    root.classList.toggle('tabs-on', on);
    sendInsets();
  }
  if (drawer) {
    var pullX = null;
    pull.addEventListener('click', function () { setDrawer(true); });
    pull.addEventListener('touchstart', function (e) { pullX = e.touches[0].clientX; }, { passive: true });
    pull.addEventListener('touchmove', function (e) {
      if (pullX !== null && e.touches[0].clientX - pullX > 24) { pullX = null; setDrawer(true); }
    }, { passive: true });
    drawer.querySelector('.walkplan__drawer-close').addEventListener('click', function () { setDrawer(false); });
    drawer.querySelector('[data-drawer-close]').addEventListener('click', function () { setDrawer(false); input.focus(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') setDrawer(false); });
  }

  // Sections side by side (News in the card): swipe sideways (or tap a dot) to switch. The row takes the height of
  // the section showing. Run again each time new news arrives (initSlides on the new box).
  function initSlides(slideBox) {
    if (!slideBox || !slideBox.classList.contains('is-multi')) return;
    var slideTrack = slideBox.querySelector('.walkplan__slides-track');
    var slidePages = slideTrack.children;
    var slideDots = slideBox.querySelectorAll('.walkplan__dot');
    var slideAt = 0, slideWait = null;
    var fitSlide = function () { if (slidePages[slideAt]) slideTrack.style.height = slidePages[slideAt].offsetHeight + 'px'; };
    var markSlide = function (i) {
      slideAt = Math.max(0, Math.min(slidePages.length - 1, i));
      for (var k = 0; k < slideDots.length; k++) {
        slideDots[k].classList.toggle('is-on', k === slideAt);
        slideDots[k].setAttribute('aria-selected', k === slideAt ? 'true' : 'false');
      }
      fitSlide();
    };
    slideTrack.addEventListener('scroll', function () {
      clearTimeout(slideWait);
      slideWait = setTimeout(function () {
        var i = Math.round(slideTrack.scrollLeft / Math.max(1, slideTrack.clientWidth));
        if (i !== slideAt) markSlide(i);
      }, 80);
    }, { passive: true });
    Array.prototype.forEach.call(slideDots, function (d, k) {
      d.addEventListener('click', function () {
        markSlide(k);
        slideTrack.scrollTo({ left: k * slideTrack.clientWidth, behavior: 'smooth' });
      });
    });
    window.addEventListener('resize', function () { if (slideBox.isConnected) { slideTrack.scrollLeft = slideAt * slideTrack.clientWidth; fitSlide(); } });
    if (window.ResizeObserver) {
      var slideWatch = new ResizeObserver(fitSlide);
      Array.prototype.forEach.call(slidePages, function (pg) { slideWatch.observe(pg); });
    }
    fitSlide();
  }
  initSlides(document.getElementById('walkplan-slides'));

  // ── News near the map, in the card above "Picked for you" ──
  // The week's walks, stories and walks other walkers shared, for where the map is looking (or where you are, or the
  // hotel): /api/near-news (walk_feed.py) sends the card's sections ready-made. Loaded again once the map moves
  // about 3 km; nothing near: the section hides.
  var newsBox = document.getElementById('lsheet-news'), newsAt = null, newsSeq = 0, newsTimer = null;
  function newsKm(a, b) {
    var k = 111.32, dx = (a[0] - b[0]) * k * Math.cos(a[1] * Math.PI / 180), dy = (a[1] - b[1]) * k;
    return Math.sqrt(dx * dx + dy * dy);
  }
  function loadNews() {
    if (!newsBox || window.SHARED_LIST) return;
    var c = HOTEL ? [Number(HOTEL.lng), Number(HOTEL.lat)]
      : (meLast && !movedByHand ? [meLast.lng, meLast.lat] : (view ? view.center : null));
    if (!c || !isFinite(c[0]) || !isFinite(c[1])) return;
    if (newsAt && newsKm(newsAt, c) < 3) return;   // the same area: keep what's there
    newsAt = c;
    var seq = ++newsSeq;
    var q = { lat: c[1].toFixed(4), lng: c[0].toFixed(4) };
    if (HOTEL && HOTEL.slug) q.hotel = HOTEL.slug;
    fetch('/api/near-news?' + new URLSearchParams(q), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (seq !== newsSeq) return;
        if (!d || !d.ok || !d.html) { newsBox.hidden = true; newsBox.innerHTML = ''; root.classList.remove('has-news'); return; }
        if (Array.isArray(d.articles) && d.articles.length) {   // so these stories open in the article pop-up
          window.ARTICLES_DATA = window.ARTICLES_DATA || [];
          var have = {};
          window.ARTICLES_DATA.forEach(function (a) { have[a.slug] = true; });
          d.articles.forEach(function (a) { if (a && a.slug && !have[a.slug]) window.ARTICLES_DATA.push(a); });
        }
        newsBox.innerHTML = d.html;   // our own server's markup (_near_news.html, escaped there)
        newsBox.hidden = false;
        root.classList.add('has-news');   // the half card opens a little taller (walk.html)
        initSlides(newsBox.querySelector('.walkplan__slides'));
      })
      .catch(function () { if (seq === newsSeq) newsAt = null; });
  }
  function queueNews() { clearTimeout(newsTimer); newsTimer = setTimeout(loadNews, 700); }
  queueNews();

  // ── The map ───────────────────────────────────────────────────────────
  var asking = null;
  function post(m) { try { frame.contentWindow.postMessage(m, origin); } catch (e) {} }
  function safeTop() {
    var probe = el('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;visibility:hidden;pointer-events:none;height:env(safe-area-inset-top, 0px)';
    document.body.appendChild(probe);
    var h = Math.round(probe.getBoundingClientRect().height) || 0;
    probe.remove();
    return h;
  }
  function exploreUrl() {
    var at = view || START;
    return directory + '/embed/explore?' + new URLSearchParams({
      lng: at.center[0].toFixed(5), lat: at.center[1].toFixed(5), z: (at.zoom || START.zoom).toFixed(2),
      style: 'mansfield', mode: 'story' }).toString();
  }
  function loadMap(url, kind) {
    if (!url || !origin) return;
    try {
      var u = new URL(url);
      if (u.origin !== origin) return;
      u.searchParams.set('safe', String(safeTop()));
      url = u.toString();
    } catch (e) { return; }
    frame.hidden = false;
    root.classList.toggle('is-exploring', kind === 'explore');
    root.classList.remove('has-panel');
    setDrawBtn(false);
    mapLoaded = false;
    frame.onload = function () {
      mapLoaded = true;
      if (asking) clearInterval(asking);
      asking = null;
      post({ type: 'mansfield:watch-view' });              // tell us what's on screen as the reader moves
      sendInsets();
      sendMe(); setTimeout(sendMe, 1500);                   // your dot, on the new map too
      centerOnMe();
      if (compassOn) post({ type: 'mansfield:compass', on: true });
      if (circle && circle.polygon) post({ type: 'mansfield:area-set', polygon: circle.polygon });
      else if (circle) post({ type: 'mansfield:circle-set', center: circle.center, radius: circle.radius });
      if (SHARED_LIST && Array.isArray(SHARED_LIST.outline) && SHARED_LIST.outline.length) {   // a plaza: its boundary line
        var sendOutline = function () { post({ type: 'mansfield:outline', rings: SHARED_LIST.outline }); };
        sendOutline(); setTimeout(sendOutline, 1200);   // the map may still be starting
      }
      if (pickPins.length && !plan) {   // the map may still be starting
        var fitShared = function () { if (SHARED_LIST) { pickFitNext = true; pickFitYou = false; } sendPickPins(); };
        fitShared(); setTimeout(fitShared, 1200);
      }
      if (kind !== 'walk' || !plan) return;
      var tries = 0;
      var stops = plan.stops.map(function (s) { return { listing: s.slug, name: s.name }; });
      function send() {
        post({ type: 'mansfield:route', stops: stops, navigate: !!plan.navigate });
        if (++tries > 20 && asking) { clearInterval(asking); asking = null; }
      }
      asking = setInterval(send, 700);
      send();
    };
    frame.src = url;
  }

  // Tell the map how much of its top our buttons cover, so a place card it opens isn't hidden behind them.
  var toolsEl = root.querySelector('.walkplan__tools');
  function sendInsets() {
    requestAnimationFrame(function () {
      var shown = toolsEl && getComputedStyle(toolsEl).display !== 'none';
      // side: on phones the account button sits in the map's top-right corner, so the
      // map keeps its route label that far in from both edges.
      // left: on iPad the This week tab sits in the middle of the left edge; while it's
      // showing, the map moves its stop list over so the tab doesn't cover it.
      var tab = document.getElementById('walkplan-pull');
      var tabOn = !!tab && window.innerWidth > 640 && root.classList.contains('tabs-on') && !root.classList.contains('map-used') && !root.classList.contains('is-walking');
      // side: 0 -- the account button now lives in the top pill, not the map's top-right corner.
      var navEl = document.getElementById('walkplan-nav'), navOn = !!navEl && getComputedStyle(navEl).display !== 'none';
      var ins = { type: 'mansfield:insets', top: Math.round(Math.max(shown ? toolsEl.getBoundingClientRect().bottom + 6 : 0,
                                                                     navOn ? navEl.getBoundingClientRect().bottom + 6 : 0)),
                  side: 0, left: tabOn ? 34 : 0 };
      // right: how much of the map My places covers while it's open beside it (laptops), so a place the map
      // shows lands in the part you can see
      ins.right = mine && root.classList.contains('mine-open') && window.innerWidth >= 641 ? Math.round(mine.getBoundingClientRect().width) : 0;
      // bottom: how much of the map the card covers, so the map keeps you and the pins in the part above it
      // (and recentres when the card is pulled down). Left as it was while the card is full, hidden behind a
      // place's card, or while drawing, so the map doesn't jump under your finger; 0 while a walk is on the map.
      if (lsheet && frame) {
        var cls = root.classList;
        if (cls.contains('has-walk') || plan) ins.bottom = 0;
        else if (!cls.contains('has-panel') && !cls.contains('is-drawing') && sheetState() !== 'full') {
          ins.bottom = Math.max(0, Math.round(frame.getBoundingClientRect().bottom - lsheet.getBoundingClientRect().top));
        }
      }
      post(ins);
    });
  }
  window.addEventListener('resize', function () { if (typeof paintArea === 'function') paintArea(); else sendInsets(); });

  // ── The search area (map view or a drawn circle) ──────────────────────
  function setDrawBtn(on) {
    // The This week / My places tabs step aside only while you're drawing, and come back when you lift
    // your finger (they used to stay hidden until the next walk, which looked like they'd gone).
    if (on !== root.classList.contains('map-used')) { if (on) hideTab(); else showTab(); }
    drawBtn.classList.toggle('is-on', on);
    drawBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    root.classList.toggle('is-drawing', on);   // just the map (and the little Cancel bar) while drawing
    var label = on ? 'Drawing: drag on the map' : (circle ? 'Redraw the area' : 'Draw an area');   // the pencil in the top pill: an icon, so the label is for screen readers
    drawBtn.querySelector('span').textContent = label;
    drawBtn.title = label;
  }
  // Phones: shorter labels so the buttons and the area chip fit on one row.
  function narrow() { return window.innerWidth < 700; }
  function paintArea() {
    // The drawn area's size chip ("2.2 km ×") is no longer shown: "New walk" clears the area with the walk,
    // and with an area but no walk yet, the same button reads "Clear area".
    areaChip.hidden = true;
    if (!plan) clearBtn.hidden = !circle;
    var clearLabel = clearBtn.querySelector('span');
    if (clearLabel) clearLabel.textContent = plan ? 'New walk' : 'Clear area';
    setDrawBtn(drawBtn.classList.contains('is-on'));
    syncIdle();
    sendInsets();
    if (typeof queuePicks === 'function') queuePicks();
  }
  // A fresh map (no walk, nothing drawn): Stories and Draw area sit centred at the very top.
  function syncIdle() { root.classList.toggle('is-idle', !plan && !circle); }
  // The map answers mansfield:draw {on}. If it doesn't, it's an older map that can't draw yet.
  var drawAck = null, areaAt = 0;
  drawBtn.addEventListener('click', function () {
    var on = !drawBtn.classList.contains('is-on');
    post({ type: 'mansfield:draw-circle', on: on });
    setDrawBtn(on);
    intro.hidden = true; hideCoach();
    clearTimeout(drawAck);
    if (on) hideTab();
    if (!on) { msg.hidden = true; return; }
    say('The map is locked. Draw round the area with your finger, like a pencil, and lift to finish. (A single tap makes a 500 m circle.)', false, true);
    drawAck = setTimeout(function () {
      setDrawBtn(false);
      say('Drawing isn’t available on this map yet. Please try again in a few minutes.', false);
    }, 2500);
  });
  areaChip.querySelector('.walkplan__area-clear').addEventListener('click', function () {
    circle = null;
    post({ type: 'mansfield:circle-clear' });
    paintArea();
    showTab();
    say('Area removed. Walks will use what’s on the map again.', false);
  });

  window.addEventListener('message', function (e) {
    if (e.source !== frame.contentWindow || e.origin !== origin || !e.data) return;
    var t = e.data.type;
    if (t === 'mansfield:compass') { if (e.data.on && !compassAsked) compassAsked = 'map'; return; }   // the map has the compass
    if (t === 'mansfield:map-theme') { root.classList.toggle('map-dark', !!e.data.dark); return; }   // a dark map: the card goes dark to match
    if (t === 'mansfield:tap') {   // one tap on the map: show News and Saved (and close the pop-out) -- not while a walk is on the map
      setTools(false);
      if (!root.classList.contains('has-walk')) setTabsOn(true);
      return;
    }
    if (t === 'mansfield:view') {
      var c = e.data.center, r = Number(e.data.radius), z = Number(e.data.zoom);
      if (Array.isArray(c) && c.length === 2 && isFinite(c[0]) && isFinite(c[1]) && r > 0) {
        view = { center: [Number(c[0]), Number(c[1])], radius: Math.round(r), zoom: isFinite(z) ? z : START.zoom };
        if (!plan && !root.classList.contains('has-panel')) { queueSugg(); queuePicks(); }   // not while a place's card is open
        queueNews();   // the news in the card follows the map
      }
      if (e.data.byUser && !plan) intro.hidden = true;   // they're looking around: get the welcome out of the way
      if (e.data.byUser) { if (!HOTEL) setTabsOn(false); setTools(false); movedByHand = true; }   // a hotel's Guide tab stays put   // moved the map and let go: tuck News and Saved away again
      return;
    }
    if (t === 'mansfield:area' || t === 'mansfield:circle') {
      // The map sends "area" (the drawn shape) and, for older pages, "circle" right after it: keep the shape.
      if (t === 'mansfield:circle' && circle && circle.polygon && Date.now() - areaAt < 2000) return;
      var cc = e.data.center, cr = Number(e.data.radius), poly = Array.isArray(e.data.polygon) ? e.data.polygon : null;
      circle = (Array.isArray(cc) && cc.length === 2 && cr > 0) ? { center: [Number(cc[0]), Number(cc[1])], radius: Math.round(cr) } : null;
      if (circle && poly && poly.length >= 4 && poly.length <= 400) circle.polygon = poly.map(function (p) { return [Number(p[0]), Number(p[1])]; });
      if (t === 'mansfield:area') areaAt = Date.now();
      setTools(false);
      paintArea();
      if (circle && lsheet) { say('Area set. Places inside it are below, or ask, e.g. “food in this area”.', false); setSheet('half'); loadPicks(true); }
      else if (circle) { say('Area set. Now ask, e.g. “Search this area for food”. The walk stays inside what you drew.', false); input.focus(); }
      return;
    }
    if (t === 'mansfield:draw') { clearTimeout(drawAck); setDrawBtn(!!e.data.on); if (e.data.on) hideTab(); return; }
    if (t === 'mansfield:panel') {   // a full-screen listing is open on the map: get our buttons out of its way
      root.classList.toggle('has-panel', !!e.data.open);
      if (e.data.open) msg.hidden = true;
      else if (mineBackFromView) { mineBackFromView = false; setMine(true, true); }   // opened from My places' View
      return;
    }
    if (!plan) return;
    if (t === 'mansfield:route-ready') {
      if (asking) { clearInterval(asking); asking = null; }
      // Fill in what a linked walk didn't know yet (names, places) from the map.
      (e.data.stops || []).forEach(function (s) {
        var mine = plan.stops.filter(function (x) { return x.slug === s.listing; })[0];
        if (!mine) return;
        if (!mine.name) mine.name = String(s.name || '');
        if (!mine.category) mine.category = String(s.category || '').replace(/_/g, ' ');
        if (mine.lat === null || mine.lat === undefined) { mine.lat = Number(s.lat); mine.lng = Number(s.lng); }
        if (!mine.color && /^#[0-9a-f]{3,8}$/i.test(s.color || '')) mine.color = s.color;
        if (s.peanut) mine.peanut = true;
      });
      legs = Array.isArray(e.data.legs) ? e.data.legs.map(Number) : null;
      post({ type: 'mansfield:route-view', view: 'full' });
      renderSheet();
      if (!plan.key) checkSaved();
      makeShare();
      loadFootprints();
    } else if (t === 'mansfield:rate') {   // a footprint rating from the map's "You're at stop 2" card
      var rslug = String(e.data.listing || ''), rsteps = Math.round(Number(e.data.steps));
      if (!window.MansfieldFootprints || !READER.signedIn || !(rsteps >= 0 && rsteps <= 5)) return;
      var rstop = plan && plan.stops.filter(function (x) { return x.slug === rslug; })[0];
      if (!rstop) return;
      window.MansfieldFootprints.rate(rslug, rsteps, { visited: true, walk: plan.key, name: rstop.name })
        .then(sendFootprints, sendFootprints);
    } else if (t === 'mansfield:route-walk') {
      legs = Array.isArray(e.data.legs) ? e.data.legs.map(Number) : legs;
      durations = Array.isArray(e.data.durations) ? e.data.durations.map(Number) : null;
      renderSheet();
    } else if (t === 'mansfield:read-about') {
      var at = Math.round(Number(e.data.index));
      openSheet(at);
      if (plan.stops[at]) track('place', [plan.stops[at]]);
    } else if (t === 'mansfield:walk') {
      root.classList.toggle('is-walking', !!e.data.on);
      if (e.data.on) setTools(false);
      if (e.data.on) track('start');
      sendInsets();   // Start walk is on: the map's walk banner takes the top
      if (e.data.on) msg.hidden = true;
      if (!e.data.on && e.data.finished) offerPost();   // reached the last stop: offer to post it to the feed
      if (!e.data.on) logWalk(!!e.data.finished, Number(e.data.reached) || 0);
    }
  });

  // ── Footprints: "worth the walk?" ratings of the stops (static/js/footprints.js) ──
  // The map gets them too, for its stop cards and the "You're at stop 2" card (mansfield:footprints).
  function sendFootprints(repaint) {
    var d = window.MansfieldFootprints && window.MansfieldFootprints.data;
    if (!d || !plan) return;
    var mine = {}, stats = {};
    plan.stops.forEach(function (x) {
      if (d.mine[x.slug]) mine[x.slug] = d.mine[x.slug];
      if (d.stats[x.slug]) stats[x.slug] = d.stats[x.slug];
    });
    post({ type: 'mansfield:footprints', signedIn: !!READER.signedIn, mine: mine, stats: stats });
    if (repaint !== false && sheet.classList.contains('is-open')) renderSheet();
  }
  function loadFootprints() {
    if (!plan || !window.MansfieldFootprints) return;
    window.MansfieldFootprints.load(plan.stops.map(function (x) { return x.slug; })).then(sendFootprints);
  }

  // ── The list of stops ─────────────────────────────────────────────────
  function legText(i) {
    var m = legs && legs[i - 1], s = durations && durations[i - 1];
    if (s > 0) return Math.max(1, Math.round(s / 60)) + ' min walk';
    if (m > 0) return m <= 2500 ? Math.max(1, Math.round(m * 1.3 / 80)) + ' min walk' : (m / 1000).toFixed(1) + ' km';
    return '';
  }
  function mapsLinks() {
    var pts = plan.stops.filter(function (s) { return s.lat !== null && s.lat !== undefined && !isNaN(s.lat); });
    if (pts.length < 2) return '';
    var part = pts.slice(0, 5);   // phones take 3 stops between the start and the end
    var ll = function (s) { return s.lat + ',' + s.lng; };
    var u = 'https://www.google.com/maps/dir/?api=1&origin=' + encodeURIComponent(ll(part[0])) + '&destination=' + encodeURIComponent(ll(part[part.length - 1]));
    if (part.length > 2) u += '&waypoints=' + encodeURIComponent(part.slice(1, -1).map(ll).join('|'));
    return u + '&travelmode=walking';
  }
  // ── Saving a stop to My places (the Saved panel), from its card ──
  // /api/places tells us which directory places (by slug) are saved; /api/places/stop saves or unsaves one.
  var savedSlugs = null, savedLoading = null;
  var BOOKMARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h11a1 1 0 0 1 1 1v16l-6.5-4.2-6.5 4.2v-16a1 1 0 0 1 1-1z"/></svg>';
  function loadSavedSlugs() {
    if (!READER.signedIn) { savedSlugs = {}; return Promise.resolve(savedSlugs); }
    if (savedLoading) return savedLoading;
    savedLoading = fetch('/api/places', { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) { savedSlugs = {}; (d.slugs || []).forEach(function (x) { savedSlugs[x] = true; }); return savedSlugs; })
      .catch(function () { savedSlugs = savedSlugs || {}; return savedSlugs; })
      .then(function (v) { savedLoading = null; return v; });
    return savedLoading;
  }
  function paintStopSave(btn, on) {
    btn.classList.toggle('is-saved', !!on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? 'Saved to My places. Tap to remove' : 'Save to My places');
  }
  function stopSaveButton(s) {
    var btn = el('button', 'wsheet__keep');
    btn.type = 'button';
    btn.innerHTML = BOOKMARK;   // icon only; the label is for screen readers (aria-label)
    paintStopSave(btn, savedSlugs && savedSlugs[s.slug]);
    if (savedSlugs === null) loadSavedSlugs().then(function () { paintStopSave(btn, savedSlugs[s.slug]); });
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!READER.signedIn) {
        if (window.MansfieldSignIn) window.MansfieldSignIn(btn, { title: 'Sign in to save places', sub: 'Saved places show up in Saved on the map.' });
        else location.href = '/account/login?next=' + encodeURIComponent(location.pathname + location.search);
        return;
      }
      if (btn.disabled) return;
      var want = !btn.classList.contains('is-saved');
      paintStopSave(btn, want);   // answer straight away; put it back if the server says no
      btn.disabled = true;
      if (window.MansfieldNative) window.MansfieldNative.haptic(want ? 'success' : 'light');
      routeApi('POST', '/api/places/stop', { slug: s.slug, saved: want }).then(function (res) {
        btn.disabled = false;
        if (res.status === 401) { paintStopSave(btn, !want); READER.signedIn = false; return; }
        if (!res.ok) { paintStopSave(btn, !want); say((res.d && res.d.error) || 'Couldn’t save that place. Try again.', false, true); return; }
        if (savedSlugs) { if (res.d.saved) savedSlugs[s.slug] = true; else delete savedSlugs[s.slug]; }
        paintStopSave(btn, res.d.saved);
      }).catch(function () { btn.disabled = false; paintStopSave(btn, !want); });
    });
    return btn;
  }
  function renderSheet() {
    if (!plan) return;
    if (editing) { renderEdit(); return; }
    if (editBtn) editBtn.hidden = !canReorder();
    if (editBar) editBar.hidden = true;
    if (mainBar) mainBar.hidden = false;
    sheetTitle.textContent = plan.title;
    sheetSub.textContent = plan.intro || (plan.stops.length + ' stops');
    sheetList.innerHTML = '';
    plan.stops.forEach(function (s, i) {
      // Compact card: a square picture (stop number on its corner) beside "STOP 1 OF 3 · 6 MIN WALK", the name,
      // stars · kind of place, the walkers' footprint score and why it's on the walk; underneath, one slim row
      // with "Worth it?" footprints and Show on map.
      var li = el('li', 'wsheet__stop wsheet__stop--card');
      if (s.slug) li.appendChild(stopSaveButton(s));   // bookmark in the corner: save this stop to My places
      var main = el('div', 'wsheet__main');
      var pic = el('div', 'wsheet__pic');
      if (directory && s.slug) {
        var img = document.createElement('img');
        img.className = 'wsheet__img';
        img.alt = '';
        img.loading = 'lazy';
        img.src = directory + '/embed/listing-photo/' + encodeURIComponent(s.slug);
        img.addEventListener('error', function () { img.remove(); pic.classList.add('is-empty'); });
        pic.appendChild(img);
      } else {
        pic.classList.add('is-empty');
      }
      var num = el('span', 'route-num wsheet__num', String(i + 1));
      num.style.setProperty('--c', s.color || '#2f5e3a');
      pic.appendChild(num);
      main.appendChild(pic);
      var body = el('div', 'wsheet__body');
      var leg = i ? legText(i) : 'Start here';
      body.appendChild(el('p', 'wsheet__kicker', 'Stop ' + (i + 1) + ' of ' + plan.stops.length + (leg ? ' · ' + leg : '')));
      body.appendChild(el('b', 'wsheet__name', s.name || 'Stop ' + (i + 1)));
      if (s.peanut) body.appendChild(peanutMark('Peanut-free options'));
      if (s.rating || s.category) {
        var rate = el('div', 'wsheet__rate');
        if (s.rating) {
          var stars = el('span', 'wsheet__stars', '★★★★★');
          stars.style.setProperty('--r', Math.max(0, Math.min(100, Number(s.rating) / 5 * 100)) + '%');
          stars.setAttribute('aria-label', Number(s.rating).toFixed(1) + ' out of 5');
          rate.appendChild(stars);
          rate.appendChild(el('span', 'wsheet__score', Number(s.rating).toFixed(1)));
        }
        if (s.category) {
          if (s.rating) rate.appendChild(el('span', 'wsheet__dot', '·'));
          rate.appendChild(el('span', 'wsheet__cat', s.category));
        }
        body.appendChild(rate);
      }
      var fp = window.MansfieldFootprints;
      var walkers = fp && s.slug ? fp.badgeEl(s.slug) : null;   // "4.6 · 3 walkers" found it worth the walk
      if (walkers) {
        var wl = el('div', 'wsheet__walkers');
        wl.appendChild(walkers);
        body.appendChild(wl);
      }
      if (s.why) body.appendChild(el('p', 'wsheet__why', s.why));
      if (s.slug && window.MansfieldPeanut && EAT_GROUPS.indexOf(s.group) >= 0) {   // a walker's peanut-free report (reviewed first)
        var pfr = el('button', 'wsheet__pfreport', s.peanut ? 'Ate peanut-free here too?' : 'Ate peanut-free here? Tell others');
        pfr.type = 'button';
        pfr.addEventListener('click', function (ev) { ev.stopPropagation(); window.MansfieldPeanut.open({ slug: s.slug, name: s.name }); });
        body.appendChild(pfr);
      }
      main.appendChild(body);
      li.appendChild(main);
      var foot = el('div', 'wsheet__foot');
      if (fp && s.slug) {
        var fpRow = fp.row(s.slug, s.name, { walk: plan.key, onRated: function () { sendFootprints(false); } });
        var lab = fpRow.querySelector('.fprow__label');
        if (lab) lab.textContent = 'Worth it?';
        foot.appendChild(fpRow);
      }
      var show = el('button', 'wsheet__show', 'Show on map');
      show.type = 'button';
      show.addEventListener('click', function () {
        closeSheet();
        post({ type: 'mansfield:focus-place', listing: s.slug, name: s.name });
      });
      foot.appendChild(show);
      li.appendChild(foot);
      sheetList.appendChild(li);
    });
    var gm = mapsLinks();
    mapsLink.hidden = !gm;
    if (gm) mapsLink.href = gm;
    paintSave();
  }
  function openSheet(highlight) {
    if (!plan) return;
    savedSlugs = null;   // fresh each time: they may have saved or removed places elsewhere
    renderSheet();
    sheet.classList.add('is-open');
    sheet.setAttribute('aria-hidden', 'false');
    var items = sheetList.children;
    Array.prototype.forEach.call(items, function (li, i) { li.classList.toggle('is-hl', i === highlight); });
    if (highlight >= 0 && items[highlight]) setTimeout(function () { items[highlight].scrollIntoView({ block: 'center' }); }, 250);
  }
  function closeSheet() {
    editing = null;    // closing drops an unfinished reorder
    sheet.classList.remove('is-open');
    sheet.setAttribute('aria-hidden', 'true');
  }
  sheet.addEventListener('click', function (e) { if (e.target.closest('[data-wsheet-close]')) closeSheet(); });

  // ── Reordering the stops ──────────────────────────────────────────────
  // "Reorder" in the list: drag a stop by its handle (or use the arrows), then "Update route" re-draws the
  // walk in that order. The reordered walk is a new walk: Save keeps it in your Routes, Share shares it.
  var editing = null;   // the stops in their new order while reordering, or null
  function canReorder() {
    return !!plan && plan.stops.length >= 2 && !plan.navigate && !root.classList.contains('is-walking') &&
      plan.stops.every(function (st) { return st.slug; });
  }
  var ICON_UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
  var ICON_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  var ICON_GRIP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8h14M5 12h14M5 16h14"/></svg>';
  var ICON_REMOVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';
  var MIN_STOPS = 2;   // a walk keeps at least two stops
  function moveStop(from, to, focusDir) {
    if (to < 0 || to >= editing.length || to === from) return;
    var st = editing.splice(from, 1)[0];
    editing.splice(to, 0, st);
    renderEdit();
    var btn = sheetList.children[to] && sheetList.children[to].querySelector(focusDir < 0 ? '.wsheet__arrow--up' : '.wsheet__arrow--down');
    if (btn && !btn.disabled) btn.focus();
  }
  function renumber() {
    Array.prototype.forEach.call(sheetList.children, function (li, i) {
      li.querySelector('.wsheet__num').textContent = String(i + 1);
      li.querySelector('.wsheet__arrow--up').disabled = i === 0;
      li.querySelector('.wsheet__arrow--down').disabled = i === sheetList.children.length - 1;
    });
  }
  function renderEdit() {
    sheetTitle.textContent = plan.title;
    sheetSub.textContent = editing.length > MIN_STOPS
      ? 'Drag to change the order, or tap × to take a stop out. Then tap Update route.'
      : 'Drag to change the order, then tap Update route. A walk needs at least ' + MIN_STOPS + ' stops.';
    if (editBtn) editBtn.hidden = true;
    if (mainBar) mainBar.hidden = true;
    if (editBar) editBar.hidden = false;
    sheetList.innerHTML = '';
    editing.forEach(function (st, i) {
      var li = el('li', 'wsheet__stop is-edit');
      li._stop = st;
      var num = el('span', 'route-num wsheet__num', String(i + 1));
      num.style.setProperty('--c', st.color || '#2f5e3a');
      li.appendChild(num);
      var body = el('div', 'wsheet__body');
      body.appendChild(el('b', 'wsheet__name', st.name || 'Stop ' + (i + 1)));
      if (st.category) body.appendChild(el('div', 'wsheet__meta', st.category));
      li.appendChild(body);
      var move = el('div', 'wsheet__move');
      var up = el('button', 'wsheet__arrow wsheet__arrow--up');
      up.type = 'button'; up.innerHTML = ICON_UP; up.setAttribute('aria-label', 'Move ' + (st.name || 'this stop') + ' earlier');
      up.addEventListener('click', function () { moveStop(editing.indexOf(st), editing.indexOf(st) - 1, -1); });
      var down = el('button', 'wsheet__arrow wsheet__arrow--down');
      down.type = 'button'; down.innerHTML = ICON_DOWN; down.setAttribute('aria-label', 'Move ' + (st.name || 'this stop') + ' later');
      down.addEventListener('click', function () { moveStop(editing.indexOf(st), editing.indexOf(st) + 1, 1); });
      var grip = el('span', 'wsheet__grip');
      grip.innerHTML = ICON_GRIP;
      grip.setAttribute('aria-hidden', 'true');
      dragWith(grip, li);
      var rm = el('button', 'wsheet__remove');
      rm.type = 'button'; rm.innerHTML = ICON_REMOVE;
      rm.setAttribute('aria-label', 'Take ' + (st.name || 'this stop') + ' out of the walk');
      rm.disabled = editing.length <= MIN_STOPS;
      rm.addEventListener('click', function () {
        if (editing.length <= MIN_STOPS) return;
        editing.splice(editing.indexOf(st), 1);
        renderEdit();
      });
      move.appendChild(up); move.appendChild(down); move.appendChild(grip); move.appendChild(rm);
      li.appendChild(move);
      sheetList.appendChild(li);
    });
    renumber();
  }
  // Drag by the handle: the stop follows your finger and the others make room as it passes their middle.
  function dragWith(grip, li) {
    var startY = 0, base = 0, id = null;
    grip.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      id = e.pointerId; startY = e.clientY; base = 0;
      try { grip.setPointerCapture(id); } catch (err) {}
      li.classList.add('is-dragging');
    });
    grip.addEventListener('pointermove', function (e) {
      if (e.pointerId !== id) return;
      var dy = e.clientY - startY;
      li.style.transform = 'translateY(' + (dy - base) + 'px)';
      var prev = li.previousElementSibling, next = li.nextElementSibling;
      var r = li.getBoundingClientRect(), mid = r.top + r.height / 2;
      if (next) {
        var nr = next.getBoundingClientRect();
        if (mid > nr.top + nr.height / 2) { var t0 = li.offsetTop; sheetList.insertBefore(next, li); base += li.offsetTop - t0; li.style.transform = 'translateY(' + (dy - base) + 'px)'; renumber(); return; }
      }
      if (prev) {
        var pr = prev.getBoundingClientRect();
        if (mid < pr.top + pr.height / 2) { var t1 = li.offsetTop; sheetList.insertBefore(li, prev); base += li.offsetTop - t1; li.style.transform = 'translateY(' + (dy - base) + 'px)'; renumber(); }
      }
    });
    function end(e) {
      if (e.pointerId !== id) return;
      id = null;
      li.classList.remove('is-dragging');
      li.style.transform = '';
      editing = Array.prototype.map.call(sheetList.children, function (x) { return x._stop; });
      renumber();
    }
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  }
  function startReorder() {
    if (!canReorder()) return;
    editing = plan.stops.slice();
    renderEdit();
  }
  function applyReorder() {
    if (!editing) return;
    var next = editing, same = next.length === plan.stops.length && next.every(function (st, i) { return st === plan.stops[i]; });
    editing = null;
    if (same) { renderSheet(); return; }
    var slugs = next.map(function (st) { return st.slug; });
    plan.stops = next;
    plan.key = ''; plan.share = ''; plan.sharing = null;
    legs = durations = null;
    saved = false;
    var q = { s: slugs.join(','), t: plan.title };
    plan.open = HOME + '?' + new URLSearchParams(q).toString();
    plan.map = directory + '/embed/route-map?' + new URLSearchParams({ s: q.s, t: q.t, style: 'mansfield', mode: 'story' }).toString();
    try { history.replaceState(null, '', plan.open); } catch (e) {}
    closeSheet();
    loadMap(plan.map, 'walk');
    renderSheet();
    checkSaved();
    say('Route updated: ' + next.map(function (st) { return st.name || 'a stop'; }).join(' → ') + '. Tap Save to keep it.', true);
  }
  if (editBtn) editBtn.addEventListener('click', startReorder);
  var cancelBtn = document.getElementById('wsheet-cancel'), applyBtn = document.getElementById('wsheet-apply');
  if (cancelBtn) cancelBtn.addEventListener('click', function () { editing = null; renderSheet(); });
  if (applyBtn) applyBtn.addEventListener('click', applyReorder);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSheet(); });
  listBtn.addEventListener('click', function () { openSheet(-1); });

  // ── What readers do with a walk ───────────────────────────────────────
  // Save, share, start and "read about" are counted (no location, no name)
  // so the weekly feed can show what people actually liked.
  function track(kind, stops) {
    if (!plan) return;
    var mine = plan;
    var list = (stops || mine.stops).filter(function (s) { return s.slug; }).map(function (s) { return { slug: s.slug, name: s.name || '' }; });
    ensureKey().then(function (key) {
      var body = JSON.stringify({ kind: kind, walk: key || (mine.share ? mine.share.slice(3) : ''), places: list });
      fetch('/api/walk-event', { method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': READER.csrf || '' }, body: body }).catch(function () {});
    });
  }

  // ── Save and share ────────────────────────────────────────────────────
  function paintSave() {
    saveBtn.classList.toggle('is-saved', saved);
    saveBtn.setAttribute('aria-pressed', saved ? 'true' : 'false');
    saveBtn.querySelector('span').textContent = saved ? 'Saved' : 'Save route';
    if (msgSave) {
      msgSave.classList.toggle('is-saved', saved);
      msgSave.setAttribute('aria-pressed', saved ? 'true' : 'false');
      msgSave.querySelector('span').textContent = saved ? 'Saved' : 'Save';
    }
  }
  function keyFor(slugs) {
    // Same key the server makes (walk: + the first 16 hex of SHA-1 of "a,b,c"), so a linked walk can be saved too.
    if (!window.crypto || !crypto.subtle || !window.TextEncoder) return Promise.resolve('');
    return crypto.subtle.digest('SHA-1', new TextEncoder().encode(slugs)).then(function (buf) {
      return 'walk:' + Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('').slice(0, 16);
    }).catch(function () { return ''; });
  }
  function ensureKey() {
    if (plan.key) return Promise.resolve(plan.key);
    return keyFor(plan.stops.map(function (s) { return s.slug; }).join(',')).then(function (k) { plan.key = k; return k; });
  }
  function checkSaved() {
    if (!READER.signedIn || !plan) return;
    ensureKey().then(function (key) {
      if (!key) return;
      fetch('/api/routes?article=' + encodeURIComponent(key), { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) { if (d && typeof d.saved === 'boolean') { saved = d.saved; paintSave(); } })
        .catch(function () {});
    });
  }
  var saving = false;
  saveBtn.addEventListener('click', function () {
    if (!plan || saving) return;
    if (needsSignIn(saveBtn)) return;
    var ready = plan.stops.filter(function (s) { return s.lat !== null && s.lat !== undefined && s.name; });
    if (ready.length < 2) { say('One moment, the map is still loading the stops.', false); return; }
    saving = true;
    ensureKey().then(function (key) {
      return fetch('/api/routes', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
        body: JSON.stringify({ article: key, title: plan.title, saved: !saved, stops: ready.map(function (s) {
          return { name: s.name, listing: s.slug, lat: s.lat, lng: s.lng, color: s.color || '#2f5e3a', category: s.category || '' };
        }) })
      });
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        saving = false;
        if (!res.ok) { say('Couldn’t save the route. Please try again.', false); return; }
        saved = !!res.d.saved;
        paintSave();
        track(saved ? 'save' : 'unsave');
        say(saved ? 'Saved to your profile, under Routes.' : 'Removed from your profile.', true);
      })
      .catch(function () { saving = false; say('Couldn’t reach the server. Please try again.', false); });
  });
  // A short link (/w/<code>) that keeps the stops, the title and the drawn
  // area. It's made as soon as a walk is ready, so tapping Share can open the
  // share sheet straight away (phones only allow that right after a tap).
  function makeShare() {
    if (!plan) return Promise.resolve('');
    if (plan.share) return Promise.resolve(plan.share);
    if (!READER.signedIn) return Promise.resolve('');
    var mine = plan;
    if (mine.sharing) return mine.sharing;
    var ready = mine.stops.filter(function (s) { return s.slug; });
    mine.sharing = fetch('/api/walk-share', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
      body: JSON.stringify({ title: mine.title, stops: ready.map(function (s) { return { slug: s.slug, name: s.name || '' }; }),
                             polygon: circle && circle.polygon ? circle.polygon : null })
    }).then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (d) { mine.sharing = null; if (d && d.ok && d.url) mine.share = d.url; return mine.share || ''; })
      .catch(function () { mine.sharing = null; return ''; });
    return mine.sharing;
  }
  function shareUrl(url) {
    if (window.MansfieldNative && window.MansfieldNative.share && window.MansfieldNative.share(url, plan.title)) return;
    if (navigator.share) {
      navigator.share({ title: plan.title, url: url }).catch(function (err) {
        if (err && err.name === 'NotAllowedError') copyUrl(url);   // the tap "expired" while the link was made
      });
      return;
    }
    copyUrl(url);
  }
  function copyUrl(url) {
    var done = function () { say('Link copied. Paste it anywhere to share this walk.', true); };
    try { navigator.clipboard.writeText(url).then(done, function () { say(url, false, true); }); } catch (e) { say(url, false, true); }
  }
  shareBtn.addEventListener('click', function () {
    if (!plan) return;
    track('share');
    if (plan.share) { shareUrl((window.SITE_URL || window.location.origin) + plan.share); return; }
    makeShare().then(function (u) { shareUrl((window.SITE_URL || window.location.origin) + (u || homePath(plan.open) || HOME)); });
  });

  // ── Speaking ──────────────────────────────────────────────────────────
  var rec = null, chunks = [], recTimer = null, stream = null;
  var canRecord = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  micBtn.hidden = !canRecord;
  function pickType() {
    var types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
    for (var i = 0; i < types.length; i++) { try { if (MediaRecorder.isTypeSupported(types[i])) return types[i]; } catch (e) {} }
    return '';
  }
  function stopTracks() { if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; } }
  function stopRecording() { clearTimeout(recTimer); if (rec && rec.state !== 'inactive') rec.stop(); }
  micBtn.addEventListener('click', function () {
    if (busy) return;
    if (rec && rec.state === 'recording') { stopRecording(); return; }
    if (needsSignIn(micBtn)) return;
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (s) {
      stream = s;
      var type = pickType();
      rec = type ? new MediaRecorder(s, { mimeType: type }) : new MediaRecorder(s);
      chunks = [];
      rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onstop = function () {
        stopTracks();
        micBtn.classList.remove('is-recording');
        micBtn.setAttribute('aria-label', 'Speak your walk');
        var blob = new Blob(chunks, { type: (rec.mimeType || type || 'audio/webm').split(';')[0] });
        rec = null;
        if (blob.size < 800) { say('I didn’t catch that. Tap the mic, speak, then tap it again.', false); return; }
        sendVoice(blob);
      };
      rec.start();
      micBtn.classList.add('is-recording');
      micBtn.setAttribute('aria-label', 'Stop recording');
      say('Listening… tap the mic again when you’re done.', false, true);
      recTimer = setTimeout(stopRecording, 20000);   // keep it short
    }).catch(function () {
      say('The microphone is off for this page. Allow it in your settings, or type instead.', false, true);
    });
  });
  function sendVoice(blob) {
    busy = true;
    form.classList.add('is-busy');
    thinking('Getting that down…');
    var fd = new FormData();
    var ext = /mp4/.test(blob.type) ? 'm4a' : /ogg/.test(blob.type) ? 'ogg' : 'webm';
    fd.append('audio', blob, 'speech.' + ext);
    fetch('/api/walk-plan/voice', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': READER.csrf || '' }, body: fd })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, d: d }; }); })
      .then(function (res) {
        busy = false;
        form.classList.remove('is-busy');
        if (res.d.error === 'guest_out') { if (GUEST) GUEST.left = 0; guestOut(); return; }
        if (!res.d.ok) { say(res.d.error || 'Couldn’t understand that. Please try again.', false, true); return; }
        input.value = res.d.text;
        ask(res.d.text);
      })
      .catch(function () {
        busy = false;
        form.classList.remove('is-busy');
        say('Couldn’t reach the server. Please try again or type instead.', false, true);
      });
  }

  // /walk?group=<id> (the Friends page) opens that group map; /walk?group=new starts one.
  var groupLink = false;   // opened that way: no first-visit welcome card on top of it
  (function () {
    var g = (new URLSearchParams(location.search || '').get('group') || '').trim();
    var withWho = (new URLSearchParams(location.search || '').get('with') || '').toLowerCase();   // "Plan a map together" on a profile
    if (!g || !mine || !/^(new|[0-9a-f]{16})$/.test(g)) return;
    try { history.replaceState(null, '', HOME); } catch (e) {}
    mineView = 'groups';
    groupLink = true;
    if (g === 'new') groupNew = { title: '', picks: /^[a-z0-9_.]{3,20}$/.test(withWho) ? [withWho] : [], stops: [] }; else openGroup(g);
    setMine(true);
  })();
  // Opened with a walk in the link (a saved route)? If not, start on the explore map.
  if (!showLinked() && !hotelDoorWalk()) { loadMap(exploreUrl(), 'explore'); if (!groupLink) welcome(); }
  if (HOTEL) setTabsOn(true);   // guests see the Guide tab straight away (no tap on the map first)
  setTimeout(function () { if (!suggAt) loadSugg(); }, 2500);   // the walk-idea cards, if the map hasn't said where it is yet
  // /walk?ask=... ("Plan a walk in Chicago" on the stories feed): plan it straight away.
  (function () {
    var asked = (new URLSearchParams(location.search || '').get('ask') || '').trim().slice(0, 200);
    if (!asked || plan) return;
    try { history.replaceState(null, '', HOME); } catch (e) {}
    input.value = asked;
    setTimeout(function () { ask(asked); }, 700);
  })();
})();
