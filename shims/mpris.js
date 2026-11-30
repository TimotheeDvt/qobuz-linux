'use strict';
// MPRIS (org.mpris.MediaPlayer2) for the Linux build.
//
// Qobuz's main process reports "now playing" through a small media-controls
// module: init() once the main window exists, setInfo({currentTrack,
// imageCover, isPlaying}) on track/state changes and reset() when playback
// stops. On Windows that module is an empty stub (the audio engine is native,
// so Chromium never sees any playback and the desktop has no idea what's
// playing). The Linux patch swaps the stub for this module, which publishes
// that state on the session bus so desktop media widgets, lock screens,
// playerctl and media keys work.
//
// `deps` holds lazy accessors into Qobuz's webpack bundle (see the patch in
// patches/patches.js; module ids are tied to the Qobuz version):
//   electron()   electron module
//   player()     main-process player (currentTrack.getPlayerOffset(), seconds)
//   actions()    { next, previous, togglePlayPause } (what the media keys use)
//   main()       main window controller: { win, show(), send(channel, ...) }
//   mediaKeys()  { enable() } global media-key shortcuts (fallback without D-Bus)
//   log(msg)     Qobuz app log

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { Bus, sessionBusPath } = require('./dbus.js');

const OBJ = '/org/mpris/MediaPlayer2';
const IFACE_ROOT = 'org.mpris.MediaPlayer2';
const IFACE_PLAYER = 'org.mpris.MediaPlayer2.Player';
const IFACE_PROPS = 'org.freedesktop.DBus.Properties';
const BUS_NAME = 'org.mpris.MediaPlayer2.qobuz';
const NO_TRACK = '/org/mpris/MediaPlayer2/TrackList/NoTrack';
const DESKTOP_ENTRY = 'qobuz-linux'; // install.sh's .desktop file name
const ART_CACHE_MAX = 30;

const INTROSPECT = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.DBus.Introspectable">
    <method name="Introspect"><arg name="xml" type="s" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Peer">
    <method name="Ping"/>
    <method name="GetMachineId"><arg name="id" type="s" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method>
    <method name="GetAll"><arg type="s" direction="in"/><arg type="a{sv}" direction="out"/></method>
    <method name="Set"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="in"/></method>
    <signal name="PropertiesChanged"><arg type="s"/><arg type="a{sv}"/><arg type="as"/></signal>
  </interface>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Pause"/>
    <method name="PlayPause"/>
    <method name="Stop"/>
    <method name="Play"/>
    <method name="Seek"><arg name="Offset" type="x" direction="in"/></method>
    <method name="SetPosition"><arg name="TrackId" type="o" direction="in"/><arg name="Position" type="x" direction="in"/></method>
    <method name="OpenUri"><arg name="Uri" type="s" direction="in"/></method>
    <signal name="Seeked"><arg name="Position" type="x"/></signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="MinimumRate" type="d" access="read"/>
    <property name="MaximumRate" type="d" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
  </interface>
</node>`;

const INTROSPECT_PARENT = (child) => `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node><node name="${child}"/></node>`;

const PARENTS = { '/': 'org', '/org': 'mpris', '/org/mpris': 'MediaPlayer2' };

const jsonKey = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

module.exports = function createMpris(deps) {
  const log = (m) => { try { deps.log(`[MPRIS] ${m}`); } catch (_) { /* logging is best effort */ } };
  const safe = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };

  const state = {
    track: null,     // Qobuz track object (title, performer, album, duration, ...)
    status: 'Stopped',
    canNext: true,
    canPrev: true,
    art: '',         // artUrl currently published
  };

  let bus = null;
  let initialized = false;
  let flushTimer = null;
  let resetTimer = null;
  let pollTimer = null;
  let retryDelay = 2000;
  let fallbackKeysEnabled = false;
  const emitted = { [IFACE_ROOT]: {}, [IFACE_PLAYER]: {} };
  let lastPos = null; // { sec, at, playing } for Seeked detection

  // ---- state -> properties ------------------------------------------------

  function trackId(t) {
    return t && t.id != null ? `/com/qobuz/track/${String(t.id).replace(/[^A-Za-z0-9_]/g, '_')}` : NO_TRACK;
  }

  function artistOf(t) {
    if (typeof t.artist === 'string') return t.artist;
    return t.performer?.name || t.artist?.name?.display || t.artist?.name || t.album?.artist?.name || '';
  }

  function metadata() {
    const t = state.track;
    const m = { 'mpris:trackid': ['o', trackId(t)] };
    if (!t) return m;
    const title = `${t.title || ''}${t.version ? ` (${t.version})` : ''}`;
    if (title) m['xesam:title'] = ['s', title];
    const artist = artistOf(t);
    if (artist) m['xesam:artist'] = ['as', [artist]];
    if (t.album?.title) m['xesam:album'] = ['s', t.album.title];
    if (t.album?.artist?.name) m['xesam:albumArtist'] = ['as', [t.album.artist.name]];
    if (t.composer?.name) m['xesam:composer'] = ['as', [t.composer.name]];
    if (t.duration > 0) m['mpris:length'] = ['x', BigInt(Math.round(t.duration * 1e6))];
    if (t.track_number > 0) m['xesam:trackNumber'] = ['i', t.track_number];
    if (t.media_number > 0) m['xesam:discNumber'] = ['i', t.media_number];
    if (t.album?.genre?.name) m['xesam:genre'] = ['as', [t.album.genre.name]];
    if (t.id != null) m['xesam:url'] = ['s', `https://open.qobuz.com/track/${t.id}`];
    if (state.art) m['mpris:artUrl'] = ['s', state.art];
    return m;
  }

  function positionSec() {
    const p = safe(() => deps.player(), null);
    if (!p || !state.track) return 0;
    return safe(() => (p.currentTrack.isOpened ? Number(p.currentTrack.getPlayerOffset()) || 0 : 0), 0);
  }

  const usec = (sec) => BigInt(Math.max(0, Math.round(sec * 1e6)));

  function props(iface) {
    if (iface === IFACE_ROOT) {
      return {
        CanQuit: ['b', true],
        CanRaise: ['b', true],
        HasTrackList: ['b', false],
        Identity: ['s', 'Qobuz'],
        DesktopEntry: ['s', DESKTOP_ENTRY],
        SupportedUriSchemes: ['as', []],
        SupportedMimeTypes: ['as', []],
      };
    }
    if (iface === IFACE_PLAYER) {
      const has = !!state.track;
      return {
        PlaybackStatus: ['s', state.status],
        Rate: ['d', 1],
        Metadata: ['a{sv}', metadata()],
        Position: ['x', usec(positionSec())],
        MinimumRate: ['d', 1],
        MaximumRate: ['d', 1],
        CanGoNext: ['b', has && state.canNext],
        CanGoPrevious: ['b', has && state.canPrev],
        CanPlay: ['b', has],
        CanPause: ['b', has],
        CanSeek: ['b', has && state.track.duration > 0],
        CanControl: ['b', true],
      };
    }
    return null;
  }

  // Coalesce state changes into one PropertiesChanged per interface.
  function changed() {
    if (flushTimer || !bus) return;
    flushTimer = setTimeout(flush, 30);
  }

  function flush() {
    flushTimer = null;
    if (!bus) return;
    for (const iface of [IFACE_ROOT, IFACE_PLAYER]) {
      const all = props(iface);
      const diff = {};
      for (const [k, v] of Object.entries(all)) {
        if (k === 'Position') continue; // clients poll/extrapolate Position; Seeked covers jumps
        const key = jsonKey(v);
        if (emitted[iface][k] !== key) { emitted[iface][k] = key; diff[k] = v; }
      }
      if (Object.keys(diff).length) {
        safe(() => bus.signal(OBJ, IFACE_PROPS, 'PropertiesChanged', 'sa{sv}as', [iface, diff, []]));
      }
    }
    resetSeekBaseline();
    updatePolling();
  }

  // ---- Seeked detection ---------------------------------------------------
  // Seeks can come from the app UI, so watch for position jumps rather than
  // only signalling the ones we initiated.

  function resetSeekBaseline() {
    lastPos = state.track ? { sec: positionSec(), at: Date.now(), playing: state.status === 'Playing' } : null;
  }

  function pollPosition() {
    if (!bus || !state.track) return;
    const now = Date.now();
    const sec = positionSec();
    if (lastPos) {
      const expected = lastPos.sec + (lastPos.playing ? (now - lastPos.at) / 1000 : 0);
      if (Math.abs(sec - expected) > 1.0) {
        safe(() => bus.signal(OBJ, IFACE_PLAYER, 'Seeked', 'x', [usec(sec)]));
      }
    }
    lastPos = { sec, at: now, playing: state.status === 'Playing' };
  }

  function updatePolling() {
    const want = !!(bus && state.track);
    if (want && !pollTimer) {
      pollTimer = setInterval(pollPosition, 1000);
      pollTimer.unref?.();
    } else if (!want && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ---- cover art ------------------------------------------------------------
  // Prefer a local file (works with every MPRIS client). Start with the small
  // cover Qobuz already downloaded for its notification, then upgrade to the
  // large one, cached under userData/mpris-art.

  let artToken = 0;

  function artDir() {
    return path.join(deps.electron().app.getPath('userData'), 'mpris-art');
  }

  function pruneArt(dir) {
    safe(() => {
      const files = fs.readdirSync(dir).map((f) => {
        const p = path.join(dir, f);
        return { p, t: fs.statSync(p).mtimeMs };
      }).sort((a, b) => b.t - a.t);
      for (const f of files.slice(ART_CACHE_MAX)) fs.unlinkSync(f.p);
    });
  }

  function updateArt(track, imageCover) {
    const token = ++artToken;
    const small = imageCover && safe(() => fs.existsSync(imageCover), false) ? pathToFileURL(imageCover).href : '';
    const large = track.album?.image?.large || track.album?.image?.small || '';
    if (large && !/^https?:\/\//.test(large)) {
      // Qobuz swaps in its own cached copy (a local path) for some albums.
      const local = large.startsWith('file:') ? large : safe(() => fs.existsSync(large), false) ? pathToFileURL(large).href : '';
      state.art = local || small;
      return;
    }
    state.art = small || large;
    if (!large || track.album?.id == null) return;
    const dir = safe(artDir, null);
    if (!dir) return;
    const file = path.join(dir, `${String(track.album.id).replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`);
    if (safe(() => fs.existsSync(file), false)) {
      state.art = pathToFileURL(file).href;
      return;
    }
    (async () => {
      const res = await deps.electron().net.fetch(large);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, data);
      await fs.promises.rename(tmp, file);
      pruneArt(dir);
      if (token === artToken) {
        state.art = pathToFileURL(file).href;
        changed();
      }
    })().catch((e) => log(`cover download failed: ${e.message}`));
  }

  // ---- controls -------------------------------------------------------------
  // Play/pause/next/previous/seek go through the renderer's own player actions
  // ("media-controls" IPC, the path the media keys and thumbar use), so the UI,
  // play queue and streaming reports stay consistent.

  function sendControl(c) {
    const m = deps.main();
    if (m && m.win) m.send('media-controls', c);
  }

  function seekTo(sec) {
    sendControl({ seekMs: Math.round(Math.max(0, sec) * 1000) });
  }

  function raise() {
    const m = deps.main();
    const w = m && m.win;
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  }

  const playerMethods = {
    Next: () => deps.actions().next(),
    Previous: () => deps.actions().previous(),
    PlayPause: () => deps.actions().togglePlayPause(),
    Play: () => { if (state.status !== 'Playing') sendControl('play'); },
    Pause: () => { if (state.status === 'Playing') sendControl('pause'); },
    Stop: () => { if (state.status === 'Playing') sendControl('pause'); },
    Seek: ([offset]) => {
      if (!state.track) return;
      const target = positionSec() + Number(offset) / 1e6;
      if (state.track.duration > 0 && target >= state.track.duration) {
        if (state.canNext) deps.actions().next();
        return;
      }
      seekTo(target);
    },
    SetPosition: ([id, pos]) => {
      if (!state.track || id !== trackId(state.track)) return;
      const sec = Number(pos) / 1e6;
      if (sec < 0 || (state.track.duration > 0 && sec > state.track.duration)) return;
      seekTo(sec);
    },
  };

  function handleCall(bus, msg) {
    const { path: p, interface: iface, member } = msg;
    const err = (name, text) => bus.replyError(msg, name, text);
    try {
      if (iface === 'org.freedesktop.DBus.Introspectable' || (!iface && member === 'Introspect')) {
        if (member !== 'Introspect') return err('org.freedesktop.DBus.Error.UnknownMethod', member);
        if (p === OBJ) return bus.reply(msg, 's', [INTROSPECT]);
        if (PARENTS[p]) return bus.reply(msg, 's', [INTROSPECT_PARENT(PARENTS[p])]);
        return err('org.freedesktop.DBus.Error.UnknownObject', p);
      }
      if (iface === 'org.freedesktop.DBus.Peer') {
        if (member === 'Ping') return bus.reply(msg);
        if (member === 'GetMachineId') {
          const id = safe(() => fs.readFileSync('/etc/machine-id', 'utf8').trim(), '')
            || safe(() => fs.readFileSync('/var/lib/dbus/machine-id', 'utf8').trim(), '');
          return bus.reply(msg, 's', [id]);
        }
        return err('org.freedesktop.DBus.Error.UnknownMethod', member);
      }
      if (p !== OBJ) return err('org.freedesktop.DBus.Error.UnknownObject', p);

      if (iface === IFACE_PROPS) {
        const [target, name] = msg.body;
        const all = props(target);
        if (!all) return err('org.freedesktop.DBus.Error.UnknownInterface', target);
        if (member === 'GetAll') return bus.reply(msg, 'a{sv}', [all]);
        if (!(name in all)) return err('org.freedesktop.DBus.Error.UnknownProperty', name);
        if (member === 'Get') return bus.reply(msg, 'v', [all[name]]);
        if (member === 'Set') return err('org.freedesktop.DBus.Error.PropertyReadOnly', name);
        return err('org.freedesktop.DBus.Error.UnknownMethod', member);
      }
      if (iface === IFACE_ROOT || (!iface && (member === 'Raise' || member === 'Quit'))) {
        if (member === 'Raise') { raise(); return bus.reply(msg); }
        if (member === 'Quit') { bus.reply(msg); return setImmediate(() => deps.electron().app.quit()); }
        return err('org.freedesktop.DBus.Error.UnknownMethod', member);
      }
      if (iface === IFACE_PLAYER || (!iface && playerMethods[member])) {
        if (member === 'OpenUri') return err('org.freedesktop.DBus.Error.NotSupported', 'OpenUri is not supported');
        const fn = playerMethods[member];
        if (!fn) return err('org.freedesktop.DBus.Error.UnknownMethod', member);
        fn(msg.body);
        return bus.reply(msg);
      }
      return err('org.freedesktop.DBus.Error.UnknownInterface', String(iface));
    } catch (e) {
      log(`${member} failed: ${e.stack || e}`);
      return err('org.freedesktop.DBus.Error.Failed', String(e.message || e));
    }
  }

  // ---- bus lifecycle --------------------------------------------------------

  async function requestName(b) {
    const DO_NOT_QUEUE = 4;
    const [res] = await b.call({
      destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus',
      member: 'RequestName', signature: 'su', body: [BUS_NAME, DO_NOT_QUEUE],
    });
    if (res === 1 || res === 4) return BUS_NAME; // primary owner / already owner
    // Name taken (another Qobuz instance?): the spec's per-instance form.
    const alt = `${BUS_NAME}.instance${process.pid}`;
    await b.call({
      destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus',
      member: 'RequestName', signature: 'su', body: [alt, DO_NOT_QUEUE],
    });
    return alt;
  }

  function enableFallbackKeys() {
    if (fallbackKeysEnabled) return;
    fallbackKeysEnabled = true;
    Mpris.controls = false;
    safe(() => deps.mediaKeys().enable());
  }

  async function connect() {
    let b;
    try {
      b = await Bus.connect();
      b.on('call', (msg) => handleCall(b, msg));
      b.on('error', (e) => log(`bus error: ${e.message}`));
      const name = await requestName(b);
      bus = b;
      retryDelay = 2000;
      for (const k of Object.keys(emitted)) emitted[k] = {};
      if (fallbackKeysEnabled) {
        fallbackKeysEnabled = false;
        Mpris.controls = true;
        safe(() => deps.mediaKeys().disable());
      }
      log(`registered ${name}`);
      b.once('close', () => {
        if (bus !== b) return;
        bus = null;
        updatePolling();
        log('bus connection closed, reconnecting');
        scheduleReconnect();
      });
      flush();
    } catch (e) {
      if (b) b.close();
      log(`unavailable: ${e.message}`);
      enableFallbackKeys(); // at least keep the X11 media-key grabs working
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    const t = setTimeout(connect, retryDelay);
    t.unref?.();
    retryDelay = Math.min(retryDelay * 2, 60000);
  }

  class Mpris {
    static init() {
      if (initialized) return;
      initialized = true;
      safe(() => {
        // Queue state the renderer sends for the (Windows) thumbar buttons.
        deps.electron().ipcMain.on('player-get-playqueue-info', (_e, info) => {
          if (!info) return;
          state.canNext = !!info.canDoNext;
          state.canPrev = !!info.canDoPrevious;
          changed();
        });
      });
      connect();
    }

    static setInfo({ currentTrack, imageCover, isPlaying } = {}) {
      clearTimeout(resetTimer);
      resetTimer = null;
      if (currentTrack) {
        const switched = !state.track || state.track.id !== currentTrack.id;
        state.track = currentTrack;
        updateArt(currentTrack, imageCover);
        if (switched && state.status === 'Stopped') state.status = 'Paused';
      }
      if (typeof isPlaying === 'boolean' && state.track) state.status = isPlaying ? 'Playing' : 'Paused';
      changed();
    }

    static reset() {
      // Track changes go through reset() then setInfo(); only clear if nothing
      // follows shortly, so widgets don't flash "stopped" between tracks.
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        resetTimer = null;
        state.track = null;
        state.art = '';
        state.status = 'Stopped';
        artToken++;
        changed();
      }, 1500);
    }
  }

  // Read by Qobuz's media-key module before it registers global shortcuts:
  // with MPRIS the desktop routes media keys to us, and keeping the X11 key
  // grabs as well would make one key press act twice.
  Mpris.controls = !!sessionBusPath();

  return Mpris;
};
