/*
 * Pulses on the walk map (pulses.py): short videos that disappear after 8 hours.
 *
 *  - The map (the directory's embed in #walkplan-map) shows a pulsing circle in each district with live
 *    clips: this page sends mansfield:pulses {pulses} and the map answers mansfield:pulse-open {id} on a tap.
 *  - The camera button (top left) opens the composer: tap the shutter for a photo, hold it to record a video
 *    (up to 8 seconds: let go any time before), or pick videos and photos; tag a place on any of them, and post. Each file goes straight to Cloudinary with a signature from /api/pulses/sign; then
 *    /api/pulses saves the post in the district you're in (its centre, never your exact spot).
 *  - Tapping a pulse opens the player: that district's clips, newest first, like stories.
 */
(function () {
  'use strict';
  var root = document.getElementById('walkplan');
  var frame = document.getElementById('walkplan-map');
  var cam = document.getElementById('walkplan-cam');
  if (!root || !frame) return;
  var READER = window.READER || { signedIn: false, csrf: '' };
  var origin = '';
  try { origin = new URL(root.getAttribute('data-directory') || '').origin; } catch (e) { return; }
  var MAX_CLIPS = 10, MAX_MB = 100, CLIP_S = 8, PHOTO_S = 5, HOLD_MS = 280;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function api(method, url, body) {
    return fetch(url, { method: method, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-CSRF-Token': READER.csrf || '' },
      body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); },
            function () { return { ok: false, status: 0, d: { error: 'Couldn’t reach the server. Check your connection.' } }; });
  }
  var PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';

  // ── The map layer ────────────────────────────────────────────────────
  var pulses = [], center = null, on = true;
  function km(a, b) {
    var dx = (a[0] - b[0]) * 111.32 * Math.cos(a[1] * Math.PI / 180), dy = (a[1] - b[1]) * 110.57;
    return Math.sqrt(dx * dx + dy * dy);
  }
  function send() {
    var list = root.classList.contains('is-walking') ? [] : pulses;
    try { frame.contentWindow.postMessage({ type: 'mansfield:pulses', pulses: list }, origin); } catch (e) {}
  }
  function load() {
    var q = center ? '?lat=' + center[1].toFixed(4) + '&lng=' + center[0].toFixed(4) : '';
    fetch('/api/pulses' + q, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        on = d.enabled !== false;
        if (cam) cam.hidden = !on;
        pulses = d.pulses || [];
        send();
      })
      .catch(function () {});
  }
  frame.addEventListener('load', function () { send(); setTimeout(send, 800); setTimeout(send, 2500); });
  window.addEventListener('message', function (e) {
    if (e.source !== frame.contentWindow || !e.data || typeof e.data.type !== 'string') return;
    var t = e.data.type;
    if (t === 'mansfield:view' && Array.isArray(e.data.center)) {
      var c = [Number(e.data.center[0]), Number(e.data.center[1])];
      if (!center || km(center, c) > 15) { center = c; load(); }
    } else if (t === 'mansfield:pulse-open') {
      openPlayer(String(e.data.id || ''));
    } else if (t === 'mansfield:walk') {
      setTimeout(send, 50);   // walking: the pulses step aside; back after
    }
  });
  load();
  setInterval(function () { if (!document.hidden) load(); }, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });

  // ── Toast ────────────────────────────────────────────────────────────
  var toastEl = null, toastTimer = null;
  function toast(text) {
    if (!toastEl) { toastEl = el('div', 'pz-toast'); toastEl.setAttribute('role', 'status'); document.body.appendChild(toastEl); }
    toastEl.textContent = text;
    toastEl.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('is-on'); }, 4000);
  }

  // ── The composer ─────────────────────────────────────────────────────
  var box = null, clips = [], here = null, district = '', busy = false;
  function whereAmI() {
    return new Promise(function (resolve) {
      if (!('geolocation' in navigator)) return resolve(null);
      navigator.geolocation.getCurrentPosition(function (p) {
        try { window.dispatchEvent(new Event('mansfield:located')); } catch (e) {}   // the walk map can show your dot now
        resolve({ lat: p.coords.latitude, lng: p.coords.longitude }); },
        function () { resolve(null); }, { enableHighAccuracy: false, maximumAge: 60000, timeout: 10000 });
    });
  }
  function thumb(c, cls, at) {   // a still of a clip: the photo itself, or a frame near the start of the video
    if (c.kind === 'photo') { var i = el('img', cls); i.alt = ''; i.src = c.url; return i; }
    var v = el('video', cls);
    v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.preload = 'metadata';
    v.src = c.url + '#t=' + at;
    return v;
  }
  function openComposer() {
    if (!READER.signedIn) { location.href = '/account/login?next=' + encodeURIComponent('/walk'); return; }
    if (!box) buildComposer();
    clips.forEach(function (c) { URL.revokeObjectURL(c.url); });
    clips = [];
    box.hidden = false;
    document.body.classList.add('pz-open');
    paintClips();
    whereLine.textContent = 'Finding where you are…';
    setCamWhere('Finding where you are…');
    here = null; district = '';
    paintPost();
    showCamera();   // ready to record straight away (falls back to the list where a live camera isn't available)
    whereAmI().then(function (at) {
      if (!at) { whereLine.textContent = 'Turn on location to post: your video shows in the district you’re in.'; setCamWhere('Turn on location to post'); return; }
      here = at;
      api('POST', '/api/pulses/where', at).then(function (res) {
        if (res.d && res.d.ok) {
          district = res.d.name;
          whereLine.innerHTML = '';
          whereLine.insertAdjacentHTML('beforeend', PIN);
          whereLine.appendChild(document.createTextNode('Shows in ' + district + ' for 8 hours, then disappears.'));
          setCamWhere(district + ' · 8 hours');
        } else { whereLine.textContent = (res.d && res.d.error) || 'Couldn’t work out where you are.'; setCamWhere('Location unavailable'); }
        paintPost();
      });
    });
  }
  function closeComposer() {
    if (busy) return;
    stopRecording(true);
    stopStream();
    if (camEl) camEl.hidden = true;
    box.hidden = true;
    document.body.classList.remove('pz-open');
    clips.forEach(function (c) { URL.revokeObjectURL(c.url); });
    clips = [];
  }
  var whereLine, list, postBtn, note, recIn, pickIn;
  function buildComposer() {
    box = el('section', 'pz');
    box.setAttribute('aria-label', 'Post videos');
    box.hidden = true;
    var head = el('div', 'pz__head');
    head.appendChild(el('h2', 'pz__title', 'New pulse'));
    var x = el('button', 'pz__close', '×');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.addEventListener('click', closeComposer);
    head.appendChild(x);
    box.appendChild(head);
    whereLine = el('p', 'pz__where');
    box.appendChild(whereLine);
    var adds = el('div', 'pz__adds');
    recIn = el('input'); recIn.type = 'file'; recIn.accept = 'video/*,image/*'; recIn.setAttribute('capture', 'environment'); recIn.hidden = true;
    pickIn = el('input'); pickIn.type = 'file'; pickIn.accept = 'video/*,image/*'; pickIn.multiple = true; pickIn.hidden = true;
    var rec = el('button', 'pz__add', 'Camera');
    rec.type = 'button';
    rec.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2.5"/><path d="M16 10.5l5-3v9l-5-3z"/></svg>');
    var pick = el('button', 'pz__add', 'Choose from library');
    pick.type = 'button';
    pick.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 13l3 3 5-6"/></svg>');
    rec.addEventListener('click', function () { if (camSupported()) showCamera(); else recIn.click(); });
    pick.addEventListener('click', function () { pickIn.click(); });
    [recIn, pickIn].forEach(function (inp) {
      inp.addEventListener('change', function () { addFiles(inp.files); inp.value = ''; });
    });
    adds.appendChild(rec); adds.appendChild(pick); adds.appendChild(recIn); adds.appendChild(pickIn);
    box.appendChild(adds);
    note = el('p', 'pz__note', 'Videos play for up to 8 seconds (longer ones stop at 8 s); photos show for 5 seconds. Up to 10 at once.');
    box.appendChild(note);
    list = el('ul', 'pz__list');
    box.appendChild(list);
    postBtn = el('button', 'pz__post', 'Post');
    postBtn.type = 'button';
    postBtn.addEventListener('click', post);
    var foot = el('div', 'pz__foot');
    foot.appendChild(postBtn);
    box.appendChild(foot);
    document.body.appendChild(box);
  }

  // ── The camera: opens ready to record ────────────────────────────────
  // A live preview fills the screen. Hold the green button to record (up to 8 seconds; it stops by
  // itself), let go to stop. Each recording joins the row of clips above the button; "Next" goes to
  // the list, where you tag places and post. The photo icon picks videos from the camera roll; the
  // arrows flip between the back and front cameras. Where the phone or browser can't do a live camera
  // (or it's refused), the list opens instead with Record and Choose videos.
  var camEl = null, camVideo, camStream = null, camFacing = 'environment', camWhereEl, camTray, camNext, camHint, camShutter, camRing;
  var recorder = null, recChunks = [], recStart = 0, recTimer = null, recRaf = 0, recMime = '', recDiscard = false;
  // Zoom: pinch the picture, or tap .5 / 1× / 2×. ".5" switches to the iPhone's ultra-wide camera when the
  // phone offers it; zooming in crops the picture. Recordings are drawn through a canvas, so the clip is
  // framed exactly as you zoomed it (if the canvas can't record, the plain camera is recorded instead).
  var camZoom = 1, camLens = 'main', camUltraId = '', camZoomEl, camZoomBtns = {}, camCanvas = null, camDraw = 0;
  var MAX_ZOOM = 5, OUT_W = 720, OUT_H = 1280;
  function camSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  }
  var HINT = 'Tap for a photo · hold to record (up to 8 s)';
  function setCamWhere(text) { if (camWhereEl) camWhereEl.lastChild.textContent = text; }
  function buildCamera() {
    camEl = el('div', 'pc');
    camEl.hidden = true;
    camVideo = el('video', 'pc__video');
    camVideo.muted = true; camVideo.playsInline = true; camVideo.setAttribute('playsinline', ''); camVideo.setAttribute('autoplay', '');
    camEl.appendChild(camVideo);
    var top = el('div', 'pc__top');
    camWhereEl = el('span', 'pc__where');
    camWhereEl.insertAdjacentHTML('afterbegin', PIN);
    camWhereEl.appendChild(document.createTextNode(''));
    top.appendChild(camWhereEl);
    var x = el('button', 'pc__round pc__close', '×');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.addEventListener('click', closeComposer);
    top.appendChild(x);
    camEl.appendChild(top);
    var bottom = el('div', 'pc__bottom');
    var row = el('div', 'pc__trayrow');
    camTray = el('div', 'pc__tray');
    camNext = el('button', 'pc__next', 'Next');
    camNext.type = 'button';
    camNext.addEventListener('click', showReview);
    row.appendChild(camTray); row.appendChild(camNext);
    bottom.appendChild(row);
    camZoomEl = el('div', 'pc__zoom');
    [['ultra', '.5'], ['1', '1×'], ['2', '2×']].forEach(function (z) {
      var b = el('button', 'pc__zbtn', z[1]);
      b.type = 'button';
      b.setAttribute('aria-label', z[0] === 'ultra' ? 'Zoom out (wide)' : 'Zoom ' + z[0] + '×');
      b.addEventListener('click', function () {
        if (z[0] === 'ultra') { if (camLens !== 'ultra' && !recorder) { camLens = 'ultra'; setZoom(1); startStream(); } return; }
        if (camLens === 'ultra' && !recorder) { camLens = 'main'; setZoom(Number(z[0])); startStream(); return; }
        setZoom(Number(z[0]));
      });
      camZoomBtns[z[0]] = b;
      camZoomEl.appendChild(b);
    });
    bottom.appendChild(camZoomEl);
    camHint = el('p', 'pc__hint', HINT);
    bottom.appendChild(camHint);
    var controls = el('div', 'pc__controls');
    var roll = el('button', 'pc__round pc__roll');
    roll.type = 'button';
    roll.setAttribute('aria-label', 'Choose videos or photos from your library');
    roll.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9.5" r="1.6"/><path d="M21 16l-5.2-5.2L7 19.5"/></svg>';
    roll.addEventListener('click', function () { pickIn.click(); });
    camShutter = el('button', 'pc__shutter');
    camShutter.type = 'button';
    camShutter.setAttribute('aria-label', 'Tap for a photo, hold to record a video');
    camShutter.innerHTML = '<svg class="pc__ring" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46"/></svg><span class="pc__dot"></span>';
    camRing = camShutter.querySelector('circle');
    var flip = el('button', 'pc__round pc__flip');
    flip.type = 'button';
    flip.setAttribute('aria-label', 'Switch camera');
    flip.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9a8 8 0 0 1 14.3-3.3L20 8M20 4v4h-4"/><path d="M20 15a8 8 0 0 1-14.3 3.3L4 16M4 20v-4h4"/></svg>';
    flip.addEventListener('click', function () {
      if (recorder) return;
      camFacing = camFacing === 'environment' ? 'user' : 'environment';
      camLens = 'main';
      setZoom(1);
      startStream();
    });
    controls.appendChild(roll); controls.appendChild(camShutter); controls.appendChild(flip);
    bottom.appendChild(controls);
    camEl.appendChild(bottom);
    // Tap for a photo. Hold to record a video: it stops when you let go (any time up to 8 seconds) or at 8 s by itself.
    var holdTimer = null, pressed = false;
    camShutter.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      if (recorder || clips.length >= MAX_CLIPS) return;
      pressed = true;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(function () { holdTimer = null; if (pressed) startRecording(); }, HOLD_MS);
    });
    camShutter.addEventListener('pointerup', function () {
      if (!pressed) return;
      pressed = false;
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; takePhoto(); return; }   // a quick tap: a photo
      stopRecording(false);
    });
    ['pointercancel', 'pointerleave'].forEach(function (t) {
      camShutter.addEventListener(t, function () {
        if (!pressed) return;
        pressed = false;
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; return; }   // slid off before it started: nothing
        stopRecording(false);
      });
    });
    camShutter.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    // Pinch anywhere on the picture to zoom (1× to 5×).
    var pts = {}, pinch0 = 0, zoom0 = 1;
    function spread() { var k = Object.keys(pts); if (k.length < 2) return 0; var a = pts[k[0]], b = pts[k[1]]; return Math.hypot(a.x - b.x, a.y - b.y); }
    camEl.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      if (Object.keys(pts).length === 2) { pinch0 = spread(); zoom0 = camZoom; }
    });
    camEl.addEventListener('pointermove', function (e) {
      if (!pts[e.pointerId]) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      if (Object.keys(pts).length === 2 && pinch0 > 0) { e.preventDefault(); setZoom(zoom0 * spread() / pinch0); }
    });
    ['pointerup', 'pointercancel'].forEach(function (t) {
      camEl.addEventListener(t, function (e) { delete pts[e.pointerId]; if (Object.keys(pts).length < 2) pinch0 = 0; });
    });
    box.appendChild(camEl);
  }
  function setZoom(z) {
    camZoom = Math.max(1, Math.min(MAX_ZOOM, Number(z) || 1));
    if (camVideo) {
      var sx = camFacing === 'user' ? -camZoom : camZoom;
      camVideo.style.transform = 'scale(' + sx + ', ' + camZoom + ')';
    }
    paintZoom();
  }
  function paintZoom() {
    if (!camZoomEl) return;
    camZoomBtns.ultra.hidden = !(camUltraId && camFacing === 'environment');
    camZoomBtns.ultra.classList.toggle('is-on', camLens === 'ultra');
    var main = camLens !== 'ultra';
    var on2 = main && camZoom >= 1.95;
    camZoomBtns['1'].classList.toggle('is-on', main && !on2);
    camZoomBtns['2'].classList.toggle('is-on', on2);
    // The lit button shows the exact zoom while pinching (1.4×, 3.2× ...).
    var z = Math.round(camZoom * 10) / 10;
    camZoomBtns['1'].textContent = main && !on2 && z > 1 ? z + '×' : '1×';
    camZoomBtns['2'].textContent = on2 && z !== 2 ? z + '×' : '2×';
  }
  function findUltraWide() {      // the iPhone's 0.5× camera, once the camera is allowed (labels are hidden before that)
    if (camUltraId || !navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices.enumerateDevices().then(function (list) {
      list.forEach(function (d) { if (d.kind === 'videoinput' && /ultra ?wide/i.test(d.label || '')) camUltraId = d.deviceId; });
      paintZoom();
    }).catch(function () {});
  }
  function stopStream() {
    stopDrawing();
    if (camStream) camStream.getTracks().forEach(function (t) { t.stop(); });
    camStream = null;
    if (camVideo) camVideo.srcObject = null;
  }
  function startStream() {
    stopStream();
    camEl.classList.toggle('is-front', camFacing === 'user');
    var video = camLens === 'ultra' && camUltraId && camFacing === 'environment'
      ? { deviceId: { exact: camUltraId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      : { facingMode: camFacing, width: { ideal: 1920 }, height: { ideal: 1080 } };   // the full 16:9 picture (the phone turns it upright)
    return navigator.mediaDevices.getUserMedia({ video: video, audio: true })
      .catch(function () { return navigator.mediaDevices.getUserMedia({ video: video, audio: false }); })   // no microphone: video only
      .catch(function (err) {
        if (camLens !== 'ultra') throw err;
        camLens = 'main'; camUltraId = '';                                                                   // no wide camera after all
        return navigator.mediaDevices.getUserMedia({ video: { facingMode: camFacing }, audio: true });
      })
      .then(function (s) {
        if (camEl.hidden) { s.getTracks().forEach(function (t) { t.stop(); }); return; }   // closed while asking
        camStream = s;
        camVideo.srcObject = s;
        var p = camVideo.play();
        if (p && p.catch) p.catch(function () {});
        setZoom(camZoom);
        findUltraWide();
      })
      .catch(function () {
        toast('The camera isn’t available. Choose videos from your camera roll instead.');
        showReview();
      });
  }
  function showCamera() {
    if (!camSupported()) { showReview(); return; }
    if (!camEl) buildCamera();
    camEl.hidden = false;
    camLens = 'main';
    setZoom(1);
    paintTray();
    startStream();
  }
  function showReview() {
    stopRecording(true);
    stopStream();
    if (camEl) camEl.hidden = true;
    paintClips();
  }
  function paintTray() {
    if (!camTray) return;
    camTray.innerHTML = '';
    clips.forEach(function (c) { camTray.appendChild(thumb(c, 'pc__thumb', 0.2)); });
    camNext.hidden = !clips.length;
    camNext.textContent = clips.length ? 'Next (' + clips.length + ')' : 'Next';
    camShutter.disabled = clips.length >= MAX_CLIPS;
    camHint.textContent = clips.length >= MAX_CLIPS ? 'That’s 10. Tap Next to post them.' : HINT;
  }
  function pickMime() {
    var types = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    for (var i = 0; i < types.length; i++) { if (window.MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(types[i])) return types[i]; }
    return '';
  }
  // The clip as framed on screen: an upright 9:16 picture, cropped further by the zoom.
  function framedStream() {
    if (!camCanvas) camCanvas = document.createElement('canvas');
    if (!camCanvas.captureStream || !camVideo.videoWidth) return null;
    camCanvas.width = OUT_W; camCanvas.height = OUT_H;
    var ctx = camCanvas.getContext('2d');
    function draw() {
      var vw = camVideo.videoWidth, vh = camVideo.videoHeight;
      if (vw && vh) {
        var a = OUT_W / OUT_H, cw = vw / vh > a ? vh * a : vw, ch = vw / vh > a ? vh : vw / a;
        cw /= camZoom; ch /= camZoom;
        ctx.drawImage(camVideo, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, OUT_W, OUT_H);
      }
      camDraw = requestAnimationFrame(draw);
    }
    draw();
    var out = camCanvas.captureStream(30);
    camStream.getAudioTracks().forEach(function (t) { out.addTrack(t); });
    return out;
  }
  function stopDrawing() { cancelAnimationFrame(camDraw); camDraw = 0; }
  // A photo of what's on screen: the same upright framing and zoom as a video, at up to 1080x1920.
  function takePhoto() {
    var vw = camVideo && camVideo.videoWidth, vh = camVideo && camVideo.videoHeight;
    if (!vw || !vh || clips.length >= MAX_CLIPS) return;
    var a = OUT_W / OUT_H, cw = vw / vh > a ? vh * a : vw, ch = vw / vh > a ? vh : vw / a;
    cw /= camZoom; ch /= camZoom;
    var w = Math.min(1080, Math.round(cw)), h = Math.round(w / a);
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(camVideo, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, w, h);
    camEl.classList.remove('is-flash'); void camEl.offsetWidth; camEl.classList.add('is-flash');
    if (navigator.vibrate) navigator.vibrate(10);
    cv.toBlob(function (blob) {
      if (!blob) { toast('Couldn’t take the photo. Try again.'); return; }
      var file;
      try { file = new File([blob], 'pulse-' + Date.now() + '.jpg', { type: 'image/jpeg' }); } catch (e) { file = blob; file.name = 'pulse.jpg'; }
      addFiles([file]);
      paintTray();
    }, 'image/jpeg', 0.9);
  }
  function startRecording() {
    if (recorder || !camStream || clips.length >= MAX_CLIPS) return;
    recMime = pickMime();
    var src = null;
    try { src = framedStream(); } catch (e) { src = null; }
    function make(stream) { return recMime ? new MediaRecorder(stream, { mimeType: recMime }) : new MediaRecorder(stream); }
    try { recorder = make(src || camStream); }
    catch (e) {
      stopDrawing();
      try { recorder = make(camStream); }      // the canvas couldn't record here: record the camera as it is
      catch (e2) { recorder = null; toast('Recording isn’t available here. Choose a video instead.'); return; }
    }
    recChunks = []; recDiscard = false;
    recorder.ondataavailable = function (e) { if (e.data && e.data.size) recChunks.push(e.data); };
    recorder.onstop = finishRecording;
    recorder.start(250);
    recStart = Date.now();
    camShutter.classList.add('is-rec');
    camHint.textContent = 'Recording…';
    if (navigator.vibrate) navigator.vibrate(15);
    recTimer = setTimeout(function () { stopRecording(false); }, CLIP_S * 1000);
    (function tick() {
      var f = Math.min(1, (Date.now() - recStart) / (CLIP_S * 1000));
      camRing.style.strokeDashoffset = String(289 * (1 - f));
      if (recorder) recRaf = requestAnimationFrame(tick);
    })();
  }
  function stopRecording(discard) {
    if (!recorder) return;
    recDiscard = !!discard;
    clearTimeout(recTimer);
    cancelAnimationFrame(recRaf);
    try { if (recorder.state !== 'inactive') recorder.stop(); else finishRecording(); } catch (e) { finishRecording(); }
  }
  function finishRecording() {
    var secs = (Date.now() - recStart) / 1000, type = (recorder && recorder.mimeType) || recMime || 'video/webm';
    recorder = null;
    stopDrawing();
    if (camShutter) camShutter.classList.remove('is-rec');
    if (camRing) camRing.style.strokeDashoffset = '289';
    if (recDiscard) return;
    if (secs < 0.5 || !recChunks.length) { paintTray(); camHint.textContent = 'Hold a little longer to record a video'; return; }
    var blob = new Blob(recChunks, { type: type.split(';')[0] });
    var ext = /mp4/.test(type) ? '.mp4' : '.webm';
    var file;
    try { file = new File([blob], 'pulse-' + Date.now() + ext, { type: blob.type }); } catch (e) { file = blob; file.name = 'pulse' + ext; }
    addFiles([file]);
    var c = clips[clips.length - 1];
    if (c && c.file === file) c.duration = Math.min(CLIP_S, secs);   // recorded clips may not report a length
    paintTray();
  }
  function addFiles(files) {
    var tooBig = 0, tooMany = 0;
    Array.prototype.forEach.call(files || [], function (f) {
      var isPhoto = /^image\//.test(f.type || '');
      if (!isPhoto && !/^video\//.test(f.type || 'video/')) return;
      if (f.size > MAX_MB * 1024 * 1024) { tooBig++; return; }
      if (clips.length >= MAX_CLIPS) { tooMany++; return; }
      var c = { file: f, url: URL.createObjectURL(f), kind: isPhoto ? 'photo' : 'video', duration: 0, place: null, progress: 0, finding: false };
      clips.push(c);
      if (isPhoto) return;
      var probe = document.createElement('video');
      probe.preload = 'metadata';
      probe.muted = true;
      probe.onloadedmetadata = function () { c.duration = probe.duration || 0; paintClips(); };
      probe.src = c.url;
    });
    if (tooBig) toast(tooBig + (tooBig === 1 ? ' file is' : ' files are') + ' over ' + MAX_MB + ' MB. Pick a shorter clip.');
    else if (tooMany) toast('Up to ' + MAX_CLIPS + ' at once.');
    paintClips();
    if (camEl && !camEl.hidden) paintTray();
  }
  function paintPost() {
    if (!postBtn) return;
    var n = clips.length;
    postBtn.disabled = busy || !n || !here || !district;
    var photos = clips.filter(function (c) { return c.kind === 'photo'; }).length, what = !photos ? 'video' : photos === n ? 'photo' : 'clip';
    postBtn.textContent = busy ? 'Posting…' : n ? 'Post ' + n + ' ' + what + (n === 1 ? '' : 's') + (district ? ' to ' + district : '') : 'Add a video or photo to post';
  }
  function paintClips() {
    list.innerHTML = '';
    clips.forEach(function (c, i) {
      var li = el('li', 'pz__clip');
      li.appendChild(thumb(c, 'pz__thumb', 0.3));
      var body = el('div', 'pz__clip-body');
      var len = c.kind === 'photo' ? 'Photo · shows for ' + PHOTO_S + ' s'
        : c.duration ? (c.duration > CLIP_S + 0.5 ? 'First 8 s of ' + Math.round(c.duration) + ' s' : Math.max(1, Math.round(c.duration)) + ' s') : 'Video';
      body.appendChild(el('span', 'pz__len', len));
      if (c.place) {
        var chip = el('span', 'pz__tag');
        chip.insertAdjacentHTML('afterbegin', PIN);
        chip.appendChild(document.createTextNode(c.place.name));
        var rm = el('button', 'pz__tag-x', '×');
        rm.type = 'button';
        rm.setAttribute('aria-label', 'Remove the place');
        rm.addEventListener('click', function () { c.place = null; paintClips(); });
        chip.appendChild(rm);
        body.appendChild(chip);
      } else if (!busy) {
        var tagBtn = el('button', 'pz__tagbtn', 'Tag a place');
        tagBtn.type = 'button';
        tagBtn.insertAdjacentHTML('afterbegin', PIN);
        tagBtn.addEventListener('click', function () { c.finding = !c.finding; paintClips(); });
        body.appendChild(tagBtn);
      }
      if (c.finding && !c.place) body.appendChild(placeFinder(c));
      if (busy) {
        var bar = el('span', 'pz__bar');
        var fill = el('i');
        fill.style.width = Math.round(c.progress * 100) + '%';
        bar.appendChild(fill);
        body.appendChild(bar);
        c.barFill = fill;
      }
      li.appendChild(body);
      if (!busy) {
        var del = el('button', 'pz__rm', '×');
        del.type = 'button';
        del.setAttribute('aria-label', c.kind === 'photo' ? 'Remove this photo' : 'Remove this video');
        del.addEventListener('click', function () { URL.revokeObjectURL(c.url); clips.splice(i, 1); paintClips(); });
        li.appendChild(del);
      }
      list.appendChild(li);
    });
    if (!clips.length) list.appendChild(el('li', 'pz__empty', 'Take a photo, record a moment, or choose from your library.'));
    paintPost();
  }
  // Search the directory (and Google, via the directory) for the place in a clip.
  function placeFinder(c) {
    var wrap = el('div', 'pz__find');
    var q = el('input', 'pz__find-in');
    q.type = 'search'; q.placeholder = 'Search a restaurant, café, place…'; q.autocomplete = 'off';
    q.setAttribute('aria-label', 'Search a place to tag');
    var out = el('ul', 'pz__find-list');
    wrap.appendChild(q); wrap.appendChild(out);
    var timer = null, seq = 0;
    q.addEventListener('input', function () {
      clearTimeout(timer);
      var text = q.value.trim();
      if (text.length < 2) { out.innerHTML = ''; return; }
      timer = setTimeout(function () {
        var mine = ++seq, at = here || { lat: 48.2082, lng: 16.3738 };
        out.innerHTML = '';
        out.appendChild(el('li', 'pz__hint', 'Searching…'));
        fetch('/api/place-search?' + new URLSearchParams({ q: text, lat: at.lat.toFixed(5), lng: at.lng.toFixed(5) }).toString(),
              { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (mine !== seq) return;
            out.innerHTML = '';
            var found = (d && d.places) || [];
            if (!found.length) { out.appendChild(el('li', 'pz__hint', 'Nothing found for “' + text + '”.')); return; }
            found.slice(0, 6).forEach(function (p) {
              var li = el('li'), b = el('button', '', p.name);
              b.type = 'button';
              var sub = [p.category, p.address].filter(Boolean).join(' · ');
              if (sub) b.appendChild(el('span', '', sub));
              b.addEventListener('click', function () {
                if (p.slug) { c.place = { slug: p.slug, name: p.name }; c.finding = false; paintClips(); return; }
                b.disabled = true;   // a place from Google: the directory adds it first
                api('POST', '/api/place-import', { placeId: p.placeId }).then(function (res) {
                  if (res.d && res.d.ok && res.d.place) { c.place = { slug: res.d.place.slug, name: res.d.place.name || p.name }; c.finding = false; paintClips(); }
                  else { b.disabled = false; toast((res.d && res.d.error) || 'Couldn’t tag that place.'); }
                });
              });
              li.appendChild(b);
              out.appendChild(li);
            });
          })
          .catch(function () { if (mine === seq) { out.innerHTML = ''; out.appendChild(el('li', 'pz__hint', 'Couldn’t search right now.')); } });
      }, 300);
    });
    setTimeout(function () { q.focus(); }, 50);
    return wrap;
  }
  function upload(sign, c) {
    return new Promise(function (resolve, reject) {
      var fd = new FormData();
      fd.append('file', c.file);
      fd.append('api_key', sign.api_key);
      Object.keys(sign.params).forEach(function (k) { fd.append(k, sign.params[k]); });
      var xhr = new XMLHttpRequest();
      xhr.open('POST', sign.url);
      xhr.upload.onprogress = function (e) {
        if (!e.lengthComputable) return;
        c.progress = e.loaded / e.total;
        if (c.barFill) c.barFill.style.width = Math.round(c.progress * 100) + '%';
      };
      xhr.onload = function () {
        var d = {};
        try { d = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status < 300 && d.public_id) { c.progress = 1; if (c.barFill) c.barFill.style.width = '100%'; resolve(d.public_id); }
        else reject(new Error((d.error && d.error.message) || 'upload failed'));
      };
      xhr.onerror = function () { reject(new Error('network')); };
      xhr.send(fd);
    });
  }
  function post() {
    if (busy || !clips.length || !here) return;
    busy = true;
    paintClips();
    var signs = {};   // one signature for videos, one for photos (they upload to different places)
    function signFor(kind) {
      if (!signs[kind]) signs[kind] = api('POST', '/api/pulses/sign', { kind: kind }).then(function (res) {
        if (!res.ok || !res.d.ok) throw new Error((res.d && res.d.error) || (res.d && res.d.verify ? '' : 'Couldn’t start the upload.'));
        return res.d;
      });
      return signs[kind];
    }
    var done = [];
    // One after another: kinder to a phone connection than all at once.
    clips.reduce(function (p, c) {
      return p.then(function () { return signFor(c.kind || 'video'); }).then(function (sign) { return upload(sign, c); }).then(function (pid) {
        done.push({ public_id: pid, kind: c.kind || 'video', seconds: c.kind === 'photo' ? null : (c.duration || null),
                    place_slug: c.place ? c.place.slug : '', place_name: c.place ? c.place.name : '' });
      });
    }, Promise.resolve()).then(function () {
      return api('POST', '/api/pulses', { lat: here.lat, lng: here.lng, clips: done });
    }).then(function (res) {
      busy = false;
      if (!res.ok || !res.d.ok) { paintClips(); if (!(res.d && res.d.verify)) toast((res.d && res.d.error) || 'Couldn’t post. Try again.'); return; }
      var where = res.d.district, id = res.d.pulse;
      closeComposer();
      toast('Posted in ' + where + '. It disappears in 8 hours.');
      load();
      setTimeout(function () { openPlayer(id); }, 400);
    }).catch(function (err) {
      busy = false;
      paintClips();
      if (err && err.message) toast(err.message === 'network' ? 'The upload stopped. Check your connection and try again.' : err.message);
    });
  }
  if (cam) cam.addEventListener('click', openComposer);

  // ── The player ───────────────────────────────────────────────────────
  var player = null, items = [], at = 0, muted = true, video, photo, bars, who, when, placeBtn, soundBtn, menu, districtLine;
  var photoRaf = 0, photoStart = 0;
  function stopPhoto() { cancelAnimationFrame(photoRaf); photoRaf = 0; }
  function playPhoto() {   // a photo stays up for PHOTO_S seconds, with its bar filling like a video's
    stopPhoto();
    photoStart = performance.now();
    (function tick(now) {
      var f = Math.min(1, ((now || performance.now()) - photoStart) / (PHOTO_S * 1000));
      var fill = bars.children[at] && bars.children[at].firstChild;
      if (fill) fill.style.width = (f * 100) + '%';
      if (f >= 1) { photoRaf = 0; step(1); return; }
      photoRaf = requestAnimationFrame(tick);
    })();
  }
  function buildPlayer() {
    player = el('section', 'pp');
    player.setAttribute('aria-label', 'Videos');
    player.hidden = true;
    bars = el('div', 'pp__bars');
    player.appendChild(bars);
    var top = el('div', 'pp__top');
    who = el('span', 'pp__who');
    when = el('span', 'pp__when');
    var meta = el('div', 'pp__meta');
    meta.appendChild(who); meta.appendChild(when);
    top.appendChild(meta);
    // Everything floats over the video in frosted pills: who and when (left), ••• and × (right).
    var acts = el('div', 'pp__acts');
    var more = el('button', 'pp__btn', '•••');
    more.type = 'button';
    more.setAttribute('aria-label', 'More');
    more.addEventListener('click', function (e) { e.stopPropagation(); toggleMenu(); });
    var close = el('button', 'pp__btn', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', function (e) { e.stopPropagation(); closePlayer(); });
    acts.appendChild(more); acts.appendChild(close);
    top.appendChild(acts);
    player.appendChild(top);
    video = el('video', 'pp__video');
    video.playsInline = true; video.setAttribute('playsinline', ''); video.setAttribute('webkit-playsinline', '');
    video.muted = true; video.preload = 'auto';
    video.addEventListener('ended', function () { step(1); });
    video.addEventListener('timeupdate', function () {
      var fill = bars.children[at] && bars.children[at].firstChild;
      if (fill && video.duration) fill.style.width = Math.min(100, video.currentTime / Math.min(video.duration, CLIP_S) * 100) + '%';
      if (video.currentTime >= CLIP_S) step(1);   // the 8-second copy may still be on its way: never more than 8 s
    });
    video.addEventListener('error', function () { if (!video.hidden) setTimeout(function () { step(1); }, 600); });
    player.appendChild(video);
    photo = el('img', 'pp__video pp__photo');
    photo.alt = '';
    photo.hidden = true;
    player.appendChild(photo);
    var prev = el('button', 'pp__zone pp__zone--prev'), next = el('button', 'pp__zone pp__zone--next');
    prev.type = next.type = 'button';
    prev.setAttribute('aria-label', 'Previous video'); next.setAttribute('aria-label', 'Next video');
    prev.addEventListener('click', function () { step(-1); });
    next.addEventListener('click', function () { step(1); });
    player.appendChild(prev); player.appendChild(next);
    var bottom = el('div', 'pp__bottom');
    districtLine = el('p', 'pp__district');
    bottom.appendChild(districtLine);
    placeBtn = el('a', 'pp__place');
    bottom.appendChild(placeBtn);
    soundBtn = el('button', 'pp__sound');   // a microphone: crossed out while the sound is off
    soundBtn.type = 'button';
    soundBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/>' +
      '<path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/><path class="pp__sound-off" d="M4 4l16 16"/></svg>';
    soundBtn.addEventListener('click', function (e) { e.stopPropagation(); muted = !muted; video.muted = muted; paintSound(); if (video.paused) video.play().catch(function () {}); });
    bottom.appendChild(soundBtn);
    player.appendChild(bottom);
    menu = el('div', 'pp__menu');
    menu.hidden = true;
    player.appendChild(menu);
    document.body.appendChild(player);
    document.addEventListener('keydown', function (e) {
      if (player.hidden) return;
      if (e.key === 'Escape') closePlayer();
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
    });
  }
  function paintSound() {
    soundBtn.classList.toggle('is-on', !muted);
    soundBtn.setAttribute('aria-pressed', muted ? 'false' : 'true');
    soundBtn.setAttribute('aria-label', muted ? 'Turn the sound on' : 'Turn the sound off');
  }
  function openPlayer(id) {
    if (!/^[0-9a-f]{16}$/.test(id)) return;
    if (!player) buildPlayer();
    fetch('/api/pulses/' + id, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        items = (d && d.clips) || [];
        if (!items.length) { toast((d && d.error) || 'These videos have disappeared.'); load(); return; }
        bars.innerHTML = '';
        items.forEach(function () { var b = el('span', 'pp__bar'); b.appendChild(el('i')); bars.appendChild(b); });
        player.hidden = false;
        document.body.classList.add('pp-open');
        show(0);
      })
      .catch(function () { toast('Couldn’t load the videos.'); });
  }
  function closePlayer() {
    if (!player) return;
    stopPhoto();
    video.pause();
    video.removeAttribute('src');
    video.load();
    player.hidden = true;
    menu.hidden = true;
    document.body.classList.remove('pp-open');
  }
  function show(i) {
    at = i;
    var c = items[i];
    menu.hidden = true;
    Array.prototype.forEach.call(bars.children, function (b, k) { b.firstChild.style.width = k < i ? '100%' : '0%'; });
    who.textContent = c.mine ? 'You' : c.by;
    when.textContent = c.ago + ' · ' + c.left;
    districtLine.innerHTML = '';
    districtLine.insertAdjacentHTML('afterbegin', PIN);
    districtLine.appendChild(document.createTextNode(c.district));
    if (c.place && c.place.slug) {
      placeBtn.hidden = false;
      placeBtn.innerHTML = '';
      placeBtn.appendChild(el('b', '', c.place.name));
      placeBtn.appendChild(el('span', '', 'Walk there →'));
      placeBtn.href = '/walk?' + new URLSearchParams({ go: c.place.slug, t: c.place.name }).toString();
    } else placeBtn.hidden = true;
    stopPhoto();
    if (c.kind === 'photo') {
      video.pause();
      video.removeAttribute('src');
      video.hidden = true;
      soundBtn.hidden = true;
      photo.hidden = false;
      photo.src = c.video;
      if (photo.complete && photo.naturalWidth) playPhoto();
      else { photo.onload = function () { if (items[at] === c) playPhoto(); }; photo.onerror = function () { if (items[at] === c) setTimeout(function () { step(1); }, 600); }; }
      return;
    }
    photo.hidden = true;
    photo.removeAttribute('src');
    video.hidden = false;
    soundBtn.hidden = false;
    video.poster = c.poster || '';
    video.src = c.video;
    video.muted = muted;
    paintSound();
    var p = video.play();
    if (p && p.catch) p.catch(function () { video.muted = muted = true; paintSound(); video.play().catch(function () {}); });
  }
  function step(d) {
    var n = at + d;
    if (n < 0) { show(0); return; }
    if (n >= items.length) { closePlayer(); return; }
    show(n);
  }
  function toggleMenu() {
    if (!menu.hidden) { menu.hidden = true; return; }
    var c = items[at];
    menu.innerHTML = '';
    function item(label, cls, fn) {
      var b = el('button', cls || '', label);
      b.type = 'button';
      b.addEventListener('click', function (e) { e.stopPropagation(); fn(); });
      menu.appendChild(b);
    }
    if (!READER.signedIn) {
      item('Sign in to report', '', function () { location.href = '/account/login?next=/walk'; });
    } else if (c.mine) {
      item('Delete my post', 'is-danger', function () {
        if (!window.confirm('Delete this post now? It’s gone for everyone.')) return;
        api('DELETE', '/api/pulses/post/' + encodeURIComponent(c.post)).then(function () { closePlayer(); load(); toast('Deleted.'); });
      });
    } else {
      item('Report', '', function () {
        api('POST', '/api/pulses/post/' + encodeURIComponent(c.post) + '/report').then(function () { menu.hidden = true; toast('Thanks. We’ll take a look.'); });
      });
      item('Block ' + c.by, 'is-danger', function () {
        if (!window.confirm('Block ' + c.by + '? You won’t see their posts, walks or comments.')) return;
        api('POST', '/api/pulses/post/' + encodeURIComponent(c.post) + '/block').then(function () { closePlayer(); load(); toast(c.by + ' is blocked.'); });
      });
    }
    item('Cancel', 'is-ghost', function () { menu.hidden = true; });
    menu.hidden = false;
  }
})();
