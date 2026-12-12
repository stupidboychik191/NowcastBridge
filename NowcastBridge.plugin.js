/**
 * @name NowcastBridge
 * @version 1.0.0
 * @description Rich Presence of what Windows is playing right now (system media sessions), ported from Nowcast: title, artist, album, cover, progress bar and a search button.
 * @author nowcast-harness
 * @authorLink https://github.com/playsin333/discord-nowcast
 * @source https://github.com/playsin333/discord-nowcast
 * @website https://github.com/playsin333/discord-nowcast
 */

/*
 * NowcastBridge — a BetterDiscord port of Nowcast (https://github.com/playsin333/discord-nowcast).
 *
 * Nowcast is a C#/WinRT program: it reads the Windows media sessions (the same
 * list the volume flyout shows — GlobalSystemMediaTransportControls), takes
 * title, artist, album, playback status, the timeline and the player's cover,
 * and publishes a Discord activity with a progress bar and a search button.
 *
 * This plugin does the same from inside Discord:
 *
 *  1. Discord's main process is Node and can hold Windows Runtime objects
 *     (`global.Window`, `global.WinMetadata` — the objects a packaged app gets
 *     natively). The plugin installs a small bridge there that opens
 *     GlobalSystemMediaTransportControlsSessionManager and reads exactly the
 *     fields Nowcast's src/Media.cs reads; the renderer asks it over IPC.
 *  2. The renderer cleans the tags (src/Media.cs Repair), makes the player's
 *     cover ready (src/CoverImage.cs) and works out the start time from the
 *     timeline (src/Engine.cs StartFor).
 *  3. The activity goes out over Discord's local RPC pipe (discord-ipc-N), the
 *     path any external Rich Presence program uses; the local activity store
 *     is set too, so this client shows it right away.
 *
 * Layout, names, the search button and the cover rules follow Nowcast's
 * src/Activity.cs, src/Sources.cs and src/Covers.cs.
 */

/* eslint-disable no-undef */

class Constants {
  static getName() {
    return 'NowcastBridge';
  }

  static getVersion() {
    return '1.0.0';
  }

  /**
   * The Discord application the activity is published under. This is the
   * well-known public Rich Presence application the 0BDFDB library and the
   * LastFM Rich Presence plugin use, so its images are already accepted.
   * Put your own application id here (discord.com/developers/applications →
   * New Application) to read "Listening to <your app>".
   */
  static getDefaultClientID() {
    return '287878008372716550';
  }

  static getClientID() {
    try {
      const custom = String((BdApi.Data.load(Constants.getName(), 'settings') || {}).clientId || '').trim();
      if (/^\d{17,20}$/.test(custom)) return custom;
    } catch (e) { /* settings are not loaded yet */ }
    return Constants.getDefaultClientID();
  }

  static getDefaultSettings() {
    return {
      enabled: true,
      clientId: '',
      searchService: 'auto',
      showProgress: true,
      hideAlbum: false,
      showPaused: false,
      button: true,
      artistBeforeAlbum: true,
      coverSource: 'player',
      hideSources: '',
      uploadUrl: '',
      uploadToken: '',
    };
  }

  static getMinPresenceInterval() {
    return 4000;
  }

  static getMaxButtonUrlLength() {
    return 512;
  }

  static getNotInstalled() {
    return 'NowcastBridge: Windows media sessions (WinRT) are not available in this Discord.';
  }
}

/* ------------------------------------------------------------------------ */
/* Settings                                                                 */
/* ------------------------------------------------------------------------ */

class SettingsManager {
  static getSettings() {
    const stored = BdApi.Data.load(Constants.getName(), 'settings') || {};
    const settings = {...Constants.getDefaultSettings(), ...stored};
    if (SettingsManager._overrides) Object.assign(settings, SettingsManager._overrides);
    return settings;
  }

  /** Tests and the settings panel apply changes without restarting the poll. */
  static useSettings(settings) {
    SettingsManager._overrides = settings;
  }

  static updateSettings(settings) {
    BdApi.Data.save(Constants.getName(), 'settings', settings);
  }

  static initializeEmptySettings() {
    const settings = SettingsManager.getSettings();
    const defaults = Constants.getDefaultSettings();
    for (const setting of Object.keys(defaults)) {
      if (typeof settings[setting] === 'undefined') settings[setting] = defaults[setting];
    }
    SettingsManager.updateSettings(settings);
    return settings;
  }
}

/* ------------------------------------------------------------------------ */
/* Discord internals                                                        */
/* ------------------------------------------------------------------------ */

class Nodes {
  /** Walks "discord_desktop_core" (Node mode only) for a store export. */
  static findStore(predicate) {
    try {
      const desktopCore = typeof process !== 'undefined' && process.mainModule && process.mainModule.require
        ? process.mainModule.require('discord_desktop_core/core')
        : null;
      if (!desktopCore || !desktopCore.__discord_desktop_core_js_own__) return null;
      const module = desktopCore.__discord_desktop_core_js_own__;
      const search = (root) => {
        if (!root || root.found) return;
        if (root.module && root.module.exports) {
          const exports = root.module.exports;
          for (const key in exports) {
            if (predicate(exports[key])) {
              root.found = exports[key];
              return;
            }
          }
        }
        if (root.children) {
          for (const child of root.children) {
            search(child);
            if (root.found) return;
          }
        }
      };
      search(module);
      return module.found || null;
    } catch (e) {
      return null;
    }
  }

  static getActivityStore() {
    return Nodes.findStore((found) => found && found.getRecentActivity === Function);
  }

  static getRPCStore() {
    return Nodes.findStore((found) => found && found.rpc && typeof found.rpc.send === 'function');
  }

  /** Discord's asset fetcher: turns images into the URLs Discord will show. */
  static getAssetFetcher() {
    if (Nodes._assetFetcher) return Nodes._assetFetcher;
    try {
      const module = BdApi.Webpack.getModule(
        (m) => Object.values(m).some((v) => typeof v === 'function' && v.toString().includes('APPLICATION_ASSETS_FETCH')),
        {first: true}
      );
      if (module) {
        Nodes._assetFetcher = Object.values(module).find(
          (v) => typeof v === 'function' && v.toString().includes('APPLICATION_ASSETS_FETCH')
        );
      }
    } catch (e) { /* older/newer Discord */ }
    return Nodes._assetFetcher;
  }

  static getLocalPresence() {
    try {
      const store = BdApi.Webpack.getModule((m) => m && typeof m.getLocalPresence === 'function', {searchExports: true});
      return store ? store.getLocalPresence() || {activities: []} : {activities: []};
    } catch (e) {
      return {activities: []};
    }
  }

  static getDispatcher() {
    try {
      const dispatcher = BdApi.Webpack.getModule(
        (m) => m && typeof m.emit === 'function' && typeof m.subscribe === 'function' && typeof m.dispatch === 'function',
        {first: true}
      );
      return dispatcher || null;
    } catch (e) {
      return null;
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Rich Presence transport                                                  */
/* ------------------------------------------------------------------------ */

class RPCManager {
  /**
   * Sends the activity over Discord's local RPC pipe (what any external Rich
   * Presence program speaks). The frame is written through Discord's own RPC
   * transport when it can be found; otherwise the main-process bridge opens
   * the named pipe itself.
   */
  static async setActivity(activity) {
    const payload = {
      cmd: 'SET_ACTIVITY',
      args: {pid: typeof process !== 'undefined' ? process.pid : 0, activity: activity || null},
      nonce: RPCManager.nonce(),
    };
    const store = Nodes.getRPCStore();
    if (store) {
      try {
        store.rpc.send('DISPATCH', payload);
        return;
      } catch (e) {
        BdApi.Logger.warn(Constants.getName(), 'RPC store could not send', e);
      }
    }
    await MainBridge.run('rpc', {payload, clientId: Constants.getClientID()});
  }

  static nonce() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
      const random = (Math.random() * 16) | 0;
      return (char === 'x' ? random : (random & 0x3) | 0x8).toString(16);
    });
  }
}

/** The activity shown on this client's own card right away. */
class LocalActivity {
  static set(activity) {
    const store = Nodes.getActivityStore();
    if (!store || !store.activities) return;
    store.activities = {...store.activities, [Constants.getClientID()]: activity};
    const dispatcher = Nodes.getDispatcher();
    if (dispatcher && typeof dispatcher.emit === 'function') dispatcher.emit('CHANGE');
  }

  static clear() {
    const store = Nodes.getActivityStore();
    if (!store || !store.activities || !store.activities[Constants.getClientID()]) return;
    const next = {...store.activities};
    delete next[Constants.getClientID()];
    store.activities = next;
    const dispatcher = Nodes.getDispatcher();
    if (dispatcher && typeof dispatcher.emit === 'function') dispatcher.emit('CHANGE');
  }
}

/* ------------------------------------------------------------------------ */
/* Main-process bridge: WinRT media sessions over Electron IPC               */
/* ------------------------------------------------------------------------ */

/**
 * Runs the media reader in Discord's main process. BetterDiscord's main process
 * accepts `bd-run-script` (it executes the code there), and the main process is
 * Node with the WinRT `Window` / `WinMetadata` objects a desktop app gets. The
 * result is used through Electron's IPC, which the renderer reaches through a
 * hidden frame of Discord's own editor page (that page gets Electron's client).
 */
class MainBridge {
  /**
   * An IPC client for Discord's main process. BetterDiscord's editor window
   * loads Discord's own `betterdiscord://editor/editor.html` and exposes an
   * `Editor` client on it; a hidden frame of that page gives the plugin the
   * same `invoke`:
   *   ipc.invoke('bd-run-script', code)  → runs `code` in the main process
   *   ipc.invoke(channel, args)          → our channels, handled there
   */
  static getElectron() {
    if (MainBridge._electron) return Promise.resolve(MainBridge._electron);
    if (MainBridge._frame) return MainBridge._frame.ready;
    const frame = document.createElement('iframe');
    frame.style.display = 'none';
    frame.src = 'betterdiscord://editor/editor.html?type=plugin&filename=__nowcastbridge__';
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Discord\'s editor page did not answer')), 10000);
      frame.addEventListener('load', () => {
        try {
          const editor = frame.contentWindow && frame.contentWindow.Editor;
          if (editor && typeof editor.read === 'function' && typeof editor.write === 'function') {
            clearTimeout(timer);
            MainBridge._electron = editor;
            resolve(editor);
            return;
          }
        } catch (e) { /* cross-origin page */ }
        clearTimeout(timer);
        reject(new Error('Discord\'s editor page did not expose its IPC client'));
      }, {once: true});
    });
    MainBridge._frame = {frame, ready};
    document.body.appendChild(frame);
    return ready;
  }

  /** Installs the main-process reader once per page load. */
  static async install() {
    if (MainBridge._installed) return MainBridge._installed;
    const job = (async () => {
      const ipc = await MainBridge.getElectron();
      await ipc.invoke('bd-run-script', MAIN_PROCESS_SOURCE);
      return ipc;
    })();
    MainBridge._installed = job;
    try {
      return await job;
    } catch (e) {
      MainBridge._installed = null;
      throw e;
    }
  }

  static async run(endpoint, argumentsObject) {
    const ipc = await MainBridge.install();
    if (typeof ipc.invoke !== 'function') throw new Error('Discord IPC invoke is not available');
    return ipc.invoke(`nowcastbridge:${endpoint}`, argumentsObject);
  }

  static dispose() {
    MainBridge._electron = null;
    MainBridge._installed = null;
    if (MainBridge._frame) {
      try { MainBridge._frame.frame.remove(); } catch (e) { /* ignore */ }
      MainBridge._frame = null;
    }
  }
}

const MAIN_PROCESS_SOURCE = [
  '(async () => {',
  '  if (global.__nowcastBridgeReady) return global.__nowcastBridgeReady;',
  '  const {ipcMain} = require("electron");',
  '  const path = require("path");',
  '  const net = require("net");',
  '  const os = require("os");',
  '  const fs = require("fs");',
  '  const system = process.env.SystemRoot || process.env.windir || "C:\\\\Windows";',
  '  global.__nowcastBridgeReady = (async () => {',
  '    const searchPath = (() => { try { return require("original-fs").searchPath; } catch (e) { return null; } })();',
  '    const innative = searchPath ? searchPath("innative.dll") : null;',
  '    const winmd = (winmdPath) => {',
  '      if (winmdPath && fs.existsSync(winmdPath)) return winmdPath;',
  '      if (innative && fs.existsSync(innative)) return innative;',
  '      return path.join(system, "System32", "WinMetadata", "Windows.winmd");',
  '    };',
  '    const withTimeout = (value, ms, what) => Promise.race([',
  '      Promise.resolve(value),',
  '      new Promise((resolve, reject) => setTimeout(() => reject(new Error((what || "WinRT call") + " timed out")), ms)),',
  '    ]);',
  '    const isContract = (name) => /\\.(FoundationContract|UniversalApiContract|Metadata\\.)/.test(name);',
  '    const managerClass = (async () => {',
  '      const W = typeof global.Window !== "undefined" ? global.Window : null;',
  '      if (!W || typeof W.requestAsync !== "function") throw new Error("WinRT is not available in Discord\'s main process");',
  '      if (typeof global.WinMetadata !== "function") throw new Error("WinMetadata is not available in Discord\'s main process");',
  '      if (!W.Windows || !W.Windows.Storage || !W.Windows.Storage.StorageFile) throw new Error("Windows.Storage is not available");',
  '      const file = winmd(null);',
  '      const storageFile = W.Windows.Storage.StorageFile;',
  '      const opened = await withTimeout(storageFile.getFileFromPathAsync(file), 20000, "Opening " + file);',
  '      const stream = await withTimeout(opened.openAsync(W.Windows.Storage.FileAccessMode.read), 20000, "Opening the metadata stream");',
  '      const reader = new global.WinMetadata(file);',
  '      reader.mode = global.WinMetadata.FILE_MODE_SHARE_DELETE;',
  '      const first = global.WinMetadata.registration(reader) || [];',
  '      const contracts = first.filter(isContract);',
  '      const rest = first.filter((name) => !isContract(name));',
  '      if (rest.length) global.WinMetadata.registration(reader, rest);',
  '      if (contracts.length) global.WinMetadata.registration(reader, contracts);',
  '      return W.Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager;',
  '    })();',
  '    const span = (value) => (value && typeof value === "object" ? Number(value.duration || 0) / 1e7 : 0);',
  '    const when = (value) => {',
  '      const parts = /(\\d+)-(\\d+)-(\\d+)[T ](\\d+):(\\d+):(\\d+)(?:\\.(\\d+))?/.exec(String(value || ""));',
  '      if (!parts) return 0;',
  '      return Date.UTC(+parts[1], +parts[2] - 1, +parts[3], +parts[4], +parts[5], +parts[6], parts[7] ? Math.floor(+parts[7] / 1000) : 0);',
  '    };',
  '    const readCover = async (thumbnail) => {',
  '      if (!thumbnail) return null;',
  '      const stream = await withTimeout(thumbnail.openReadAsync(), 5000, "Cover stream");',
  '      if (!stream) return null;',
  '      const size = Math.min(Number(stream.size) || 0, 8 * 1024 * 1024);',
  '      if (!size) return null;',
  '      const buffer = Buffer.alloc(size);',
  '      const array = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length);',
  '      const options = global.Window.Windows.Storage.Streams.InputStreamOptions.none;',
  '      await withTimeout(stream.readAsync(array, size, options), 5000, "Cover read");',
  '      return buffer.length > 1 ? buffer.toString("base64") : null;',
  '    };',
  '    const readSessions = async (options) => {',
  '      const manager = await withTimeout((await managerClass).requestAsync(), 20000, "The media session manager");',
  '      let currentApp = null;',
  '      try { const current = manager.getCurrentSession(); currentApp = current ? current.sourceAppUserModelId : null; } catch (e) {}',
  '      const tracks = [];',
  '      for (const session of Array.from(manager.getSessions())) {',
  '        try {',
  '          const properties = await withTimeout(session.tryGetMediaPropertiesAsync(), 3000, "Media properties");',
  '          if (!properties) continue;',
  '          const title = properties.title || "";',
  '          const artist = properties.artist || "";',
  '          if (!title && !artist) continue;',
  '          const app = session.sourceAppUserModelId || "";',
  '          const track = {app, title, artist, album: properties.albumTitle || "", playing: false, current: app === currentApp, position: 0, duration: 0, updatedAt: 0};',
  '          try { track.playing = String(session.getPlaybackInfo().playbackStatus) === "Playing"; } catch (e) {}',
  '          try {',
  '            const timeline = session.getTimelineProperties();',
  '            const start = span(timeline.startTime);',
  '            track.position = span(timeline.position) - start;',
  '            track.duration = span(timeline.endTime) - start;',
  '            track.updatedAt = when(timeline.lastUpdatedTime);',
  '          } catch (e) { track.position = track.duration = track.updatedAt = 0; }',
  '          if (options && options.cover) {',
  '            try { track.cover = await readCover(properties.thumbnail); } catch (e) { track.cover = null; }',
  '          }',
  '          tracks.push(track);',
  '        } catch (e) { /* the session closed between the calls */ }',
  '      }',
  '      return tracks;',
  '    };',
  '    const ipcPaths = () => {',
  '      if (process.platform === "win32") return Array.from({length: 10}, (_, i) => "\\\\\\\\?\\\\pipe\\\\discord-ipc-" + i);',
  '      const base = process.platform === "darwin" ? (process.env.TMPDIR || os.tmpdir())',
  '        : (process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || process.env.TEMP || os.tmpdir()).replace(/\\/$/, "");',
  '      return Array.from({length: 10}, (_, i) => base + "/discord-ipc-" + i);',
  '    };',
  '    const encode = (op, data) => {',
  '      const json = JSON.stringify(data);',
  '      const length = Buffer.byteLength(json);',
  '      const packet = Buffer.alloc(8 + length);',
  '      packet.writeInt32LE(op, 0);',
  '      packet.writeInt32LE(length, 4);',
  '      packet.write(json, 8, length, "utf8");',
  '      return packet;',
  '    };',
  '    const pipe = {socket: null, buffer: Buffer.alloc(0), clientId: null};',
  '    const connectPipe = (clientId) => new Promise((resolve, reject) => {',
  '      const candidates = ipcPaths();',
  '      let index = 0;',
  '      const next = () => {',
  '        if (index >= candidates.length) return reject(new Error("Discord is not running (no discord-ipc pipe found)"));',
  '        const socket = net.createConnection(candidates[index++]);',
  '        socket.once("error", () => { socket.destroy(); next(); });',
  '        socket.once("connect", () => {',
  '          pipe.socket = socket;',
  '          pipe.buffer = Buffer.alloc(0);',
  '          socket.on("data", (chunk) => {',
  '            pipe.buffer = pipe.buffer.length ? Buffer.concat([pipe.buffer, chunk]) : chunk;',
  '            while (pipe.buffer.length >= 8) {',
  '              const op = pipe.buffer.readInt32LE(0);',
  '              const length = pipe.buffer.readInt32LE(4);',
  '              if (length < 0 || length > 4194304) { socket.destroy(); return; }',
  '              if (pipe.buffer.length < 8 + length) return;',
  '              const raw = pipe.buffer.subarray(8, 8 + length).toString("utf8");',
  '              pipe.buffer = pipe.buffer.subarray(8 + length);',
  '              let data = null;',
  '              try { data = JSON.parse(raw); } catch (e) { continue; }',
  '              if (op === 3) socket.write(encode(4, data));',
  '            }',
  '          });',
  '          socket.on("close", () => { if (pipe.socket === socket) pipe.socket = null; });',
  '          socket.on("error", () => {});',
  '          socket.write(encode(0, {v: 1, client_id: clientId}));',
  '          resolve();',
  '        });',
  '      };',
  '      next();',
  '    });',
  '    const sendPresence = async (clientId, payload) => {',
  '      if (!pipe.socket || pipe.socket.destroyed || pipe.clientId !== clientId) {',
  '        pipe.socket = null;',
  '        pipe.clientId = clientId;',
  '        await connectPipe(clientId);',
  '      }',
  '      pipe.socket.write(encode(1, payload));',
  '      return {ok: true};',
  '    };',
  '    return {readSessions, sendPresence};',
  '  })();',
  '  ipcMain.handle("nowcastbridge:media", async (_event, options) => {',
  '    try { return {ok: true, tracks: await (await global.__nowcastBridgeReady).readSessions(options || {})}; }',
  '    catch (error) { return {ok: false, error: String((error && error.message) || error)}; }',
  '  });',
  '  ipcMain.handle("nowcastbridge:rpc", async (_event, args) => {',
  '    try { return await (await global.__nowcastBridgeReady).sendPresence(args.clientId, args.payload); }',
  '    catch (error) { return {ok: false, error: String((error && error.message) || error)}; }',
  '  });',
  '  await global.__nowcastBridgeReady;',
  '  return {ok: true};',
  '})()',
].join('\n');

/* ------------------------------------------------------------------------ */
/* Media sessions in the shape Nowcast uses (src/Media.cs)                  */
/* ------------------------------------------------------------------------ */

class Media {
  /** The handful of known garbage tags titles carry (Nowcast Media.junk). */
  static getJunk() {
    return /\s*[(\[](?:official\s+)?(?:music\s+|lyric\s+)?(?:video|audio|visuali[sz]er|lyrics?)(?:\s+video)?[)\]]|\s*[(\[](?:hd|hq|4k|official|клип|премьера клипа|премьера)[)\]]/i;
  }

  static getDashed() {
    return /^(.+?)\s+[-–—]\s+(.+)$/;
  }

  /** Nowcast Media.Read: every session that has something to show. */
  static async read(options) {
    const result = await MainBridge.run('media', options || {});
    if (!result || !result.ok) throw new Error((result && result.error) || 'Media bridge did not answer');
    return result.tracks.map((track) => Media.repair({...track, source: Sources.resolve(track.app)}));
  }

  /**
   * Nowcast Media.Repair: site tags taken out of titles, "Artist - Title"
   * split, "Artist - Topic"/"ArtistVEVO" channel names cleaned up.
   */
  static repair(track) {
    let artist = String(track.artist || '').trim();
    let title = String(track.title || '').replace(Media.getJunk(), '').trim();
    if (!artist) {
      const match = Media.getDashed().exec(title);
      if (match) {
        artist = match[1];
        title = match[2];
      }
    }
    artist = artist.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/, '').trim();
    track.artist = artist;
    track.title = title;
    return track;
  }

  /** Nowcast Media.ReadTimeline with the start worked out (Engine.StartFor). */
  static startFor(track, now) {
    const position = Number(track.position) || 0;
    const duration = Number(track.duration) || 0;
    const updatedAt = Number(track.updatedAt) || 0;
    if (duration <= 0 && position <= 0 && updatedAt === 0) return 0;
    let milliseconds = position * 1000;
    if (track.playing && updatedAt > 0) milliseconds += Math.max(0, now - updatedAt);
    if (duration > 0) milliseconds = Math.min(milliseconds, duration * 1000);
    const start = now - Math.max(0, milliseconds);
    return start < now ? Math.round(start) : 0;
  }

  static keyOf(track) {
    return `${track.app}|${track.artist}|${track.title}`;
  }

  /** Nowcast Engine.Pick: what plays, a track with a length first. */
  static pick(sessions, shownKey, settings) {
    const hidden = String(settings.hideSources || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    const visible = sessions.filter(
      (session) => !hidden.some((value) => session.app.toLowerCase().includes(value) || session.source.name.toLowerCase().includes(value))
    );
    let pool = visible.filter((session) => session.playing);
    if (!pool.length && settings.showPaused) pool = visible;
    if (!pool.length) return null;
    const timed = pool.filter((session) => session.duration > 0);
    if (timed.length) pool = timed;
    return pool.find((session) => Media.keyOf(session) === shownKey)
      || pool.find((session) => session.current)
      || pool[0];
  }
}

/* ------------------------------------------------------------------------ */
/* Source names and search sites (Nowcast src/Sources.cs)                   */
/* ------------------------------------------------------------------------ */

class Sources {
  static getRules() {
    return [
      {pattern: /yandex.*music|music.*yandex|яндекс.?музык/i, name: 'Яндекс Музыка', search: null},
      {pattern: /spotify/i, name: 'Spotify', search: 'https://open.spotify.com/search/'},
      {pattern: /soundcloud/i, name: 'SoundCloud', search: 'https://soundcloud.com/search?q='},
      {pattern: /youtube.?music/i, name: 'YouTube Music', search: 'https://music.youtube.com/search?q='},
      {pattern: /youtube/i, name: 'YouTube', search: 'https://www.youtube.com/results?search_query=', video: true},
      {pattern: /twitch/i, name: 'Twitch', search: 'https://www.twitch.tv/search?term=', video: true},
      {pattern: /telegram/i, name: 'Telegram', search: null},
      {pattern: /vk.?music|vkontakte|вконтакте|\bvk\b|\bвк\b/i, name: 'VK Музыка', search: 'https://vk.com/audio?q='},
      {pattern: /applemusic|apple music|itunes/i, name: 'Apple Music', search: 'https://music.apple.com/search?term='},
      {pattern: /zunemusic/i, name: 'Медиаплеер Windows', search: null},
      {pattern: /aimp/i, name: 'AIMP', search: null},
      {pattern: /foobar/i, name: 'foobar2000', search: null},
      {pattern: /vlc/i, name: 'VLC', search: null},
      {pattern: /musicbee/i, name: 'MusicBee', search: null},
      {pattern: /yandex|^browser/i, name: 'Яндекс Браузер', search: null, browser: true},
      {pattern: /chrome/i, name: 'Chrome', search: null, browser: true},
      {pattern: /msedge|microsoftedge/i, name: 'Edge', search: null, browser: true},
      {pattern: /firefox|^[0-9A-F]{16}$/, name: 'Firefox', search: null, browser: true},
      {pattern: /opera/i, name: 'Opera', search: null, browser: true},
      {pattern: /vivaldi/i, name: 'Vivaldi', search: null, browser: true},
      {pattern: /brave/i, name: 'Brave', search: null, browser: true},
      {pattern: /thorium/i, name: 'Thorium', search: null, browser: true},
    ];
  }

  static match(text) {
    for (const rule of Sources.getRules()) {
      if (rule.pattern.test(text || '')) return rule;
    }
    return null;
  }

  /** "Microsoft.ZuneMusic_8wekyb3d8bbwe!App" or "AIMP.exe" → "ZuneMusic". */
  static fallback(app) {
    let name = String(app || '').replace(/!.*$/, '').replace(/_[a-z0-9]{13}$/, '').replace(/\.exe$/i, '');
    const parts = name.split('.');
    name = parts[parts.length - 1];
    return name || 'Музыка';
  }

  static resolve(app) {
    const rule = Sources.match(app);
    // Firefox names itself by a hash of its folder (308046B0AF4A39CB in the
    // usual one, other 16 hex digits elsewhere and in its forks).
    const isFirefox = Boolean(rule && rule.name === 'Firefox');
    return {
      name: rule ? rule.name : Sources.fallback(app),
      search: rule ? rule.search : null,
      isVideo: Boolean(rule && rule.video),
      isBrowser: Boolean(rule && rule.browser) || isFirefox,
    };
  }

  /** The sites the search button may point at (the plugin's settings). */
  static youtubeSite() {
    return 'https://www.youtube.com/results?search_query=';
  }

  static getSites() {
    return {
      youtube: {url: 'https://www.youtube.com/results?search_query=', name: 'YouTube'},
      youtubeMusic: {url: 'https://music.youtube.com/search?q=', name: 'YouTube Music'},
      spotify: {url: 'https://open.spotify.com/search/', name: 'Spotify'},
      soundcloud: {url: 'https://soundcloud.com/search?q=', name: 'SoundCloud'},
      yandex: {url: 'https://music.yandex.ru/search?text=', name: 'Яндекс Музыке'},
      vk: {url: 'https://vk.com/audio?q=', name: 'VK Музыке'},
      appleMusic: {url: 'https://music.apple.com/search?term=', name: 'Apple Music'},
      twitch: {url: 'https://www.twitch.tv/search?term=', name: 'Twitch'},
    };
  }
}

/* ------------------------------------------------------------------------ */
/* Text helpers (Nowcast src/Activity.cs Limit)                             */
/* ------------------------------------------------------------------------ */

class Text {
  /** Discord takes strings of 2 to 128 characters (button labels: 32). */
  static limit(text, max = 128) {
    let value = String(text || '').trim().replace(/\s+/g, ' ');
    if (!value) return '\u2800';
    if (value.length > max) {
      let cut = max - 1;
      const code = value.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--;
      value = `${value.slice(0, cut)}\u2026`;
    }
    while (value.length < 2) value += '\u2800';
    return value;
  }
}

/* ------------------------------------------------------------------------ */
/* Covers (Nowcast src/CoverImage.cs, src/Covers.cs)                       */
/* ------------------------------------------------------------------------ */

class Covers {
  /**
   * The player's picture made ready for Discord the way Nowcast does it: the
   * logo strip under Spotify's artwork is cut off, more than 300 px is scaled
   * down and an opaque picture becomes a JPEG.
   */
  static async prepare(dataUri) {
    if (!dataUri) return null;
    try {
      const response = await fetch(dataUri);
      const blob = await response.blob();
      if (blob.type === 'image/gif') return dataUri;
      const bitmap = await createImageBitmap(blob);
      const area = Covers.artArea(bitmap);
      const scale = Math.min(1, 300 / Math.max(area.width, area.height));
      const width = Math.max(1, Math.round(area.width * scale));
      const height = Math.max(1, Math.round(area.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return dataUri;
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, area.x, area.y, area.width, area.height, 0, 0, width, height);
      if (typeof bitmap.close === 'function') bitmap.close();
      const type = Covers.isOpaque(context, width, height) ? 'image/jpeg' : 'image/png';
      const encoded = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.88));
      if (!encoded) return dataUri;
      const bytes = new Uint8Array(await encoded.arrayBuffer());
      let binary = '';
      for (let index = 0; index < bytes.length; index += 8192) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 8192));
      }
      return `data:${type};base64,${btoa(binary)}`;
    } catch (e) {
      BdApi.Logger.debug(Constants.getName(), 'Cover not prepared, sent as it is', e);
      return dataUri;
    }
  }

  /** The artwork part of a picture (Nowcast cuts a logo off a transparent strip). */
  static artArea(bitmap) {
    const whole = {x: 0, y: 0, width: bitmap.width, height: bitmap.height};
    if (bitmap.width < 32 || bitmap.height < 32) return whole;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d', {willReadFrequently: true});
      context.drawImage(bitmap, 0, 0);
      const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const first = new Int32Array(bitmap.height).fill(-1);
      const last = new Int32Array(bitmap.height).fill(-1);
      for (let y = 0; y < bitmap.height; y++) {
        for (let x = 0; x < bitmap.width; x++) {
          if (data[(y * bitmap.width + x) * 4 + 3] <= 32) continue;
          if (first[y] < 0) first[y] = x;
          last[y] = x;
        }
      }
      let bestTop = -1;
      let bestBottom = -1;
      let runs = 0;
      let top = -1;
      for (let y = 0; y <= bitmap.height; y++) {
        const filled = y < bitmap.height && first[y] >= 0;
        if (filled && top < 0) top = y;
        if (!filled && top >= 0) {
          runs++;
          if (bestTop < 0 || y - top > bestBottom - bestTop + 1) {
            bestTop = top;
            bestBottom = y - 1;
          }
          top = -1;
        }
      }
      if (runs >= 2 && bestTop >= 0) {
        const artHeight = bestBottom - bestTop + 1;
        if (artHeight >= 32 && artHeight >= bitmap.height / 2) {
          let left = bitmap.width;
          let right = 0;
          for (let y = bestTop; y <= bestBottom; y++) {
            if (first[y] >= 0 && first[y] < left) left = first[y];
            if (last[y] > right) right = last[y];
          }
          if (right - left + 1 >= 32) return {x: left, y: bestTop, width: right - left + 1, height: artHeight};
        }
      }
    } catch (e) { /* not readable: use it whole */ }
    return whole;
  }

  /** Up to half a percent see-through is let go (rounded corners). */
  static isOpaque(context, width, height) {
    try {
      const data = context.getImageData(0, 0, width, height).data;
      let seeThrough = 0;
      for (let index = 3; index < data.length; index += 4) if (data[index] < 250) seeThrough++;
      return seeThrough * 200 <= width * height;
    } catch (e) {
      return true;
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Activity (Nowcast src/Activity.cs)                                      */
/* ------------------------------------------------------------------------ */

class Activity {
  /**
   * The activity for the current track. The lines follow Nowcast: the title
   * and the artist, or "Artist — Title" and the source when the source has no
   * Discord application of its own (the general application is the one used
   * here, so the source gets a line).
   */
  static build(track, start, image) {
    const settings = SettingsManager.getSettings();
    const artist = track.artist || track.source.name;
    const line1 = track.artist ? `${track.artist} — ${track.title}` : track.title;
    const activity = {
      application_id: Constants.getClientID(),
      type: track.source.isVideo ? 3 : 2,
      name: 'NowcastBridge',
      details: Text.limit(line1),
      state: Text.limit(track.playing ? track.source.name : `${track.source.name} · на паузе`),
      status_display_type: 1,
      instance: false,
      flags: 1,
    };
    if (!artist) delete activity.status_display_type;

    const assets = {};
    if (image) assets.large_image = image;
    if (track.album) {
      if (!settings.hideAlbum) assets.large_text = Text.limit(track.album);
    } else if (track.artist) {
      assets.large_text = Text.limit(track.artist);
    }
    if (Object.keys(assets).length) activity.assets = assets;

    if (settings.showProgress && track.playing && start) {
      activity.timestamps = {start};
      if (track.duration > 0) activity.timestamps.end = Math.round(start + track.duration * 1000);
    }

    if (settings.button) {
      const button = Activity.button(track, settings);
      if (button) {
        activity.buttons = [button.label];
        activity.metadata = {button_urls: [button.url]};
      }
    }
    return activity;
  }

  /**
   * Nowcast Activity.Button: a search for the track in the same service (the
   * players do not tell Windows the track's link), YouTube otherwise. Discord
   * turns down a status whose button link is over 512 characters, so the
   * query is cut to fit.
   */
  static button(track, settings) {
    const sites = Sources.getSites();
    let site;
    let name;
    if (settings.searchService && settings.searchService !== 'auto') {
      const chosen = sites[settings.searchService];
      if (chosen) {
        site = chosen.url;
        name = chosen.name;
      }
    }
    if (!site && track.source.search) {
      site = track.source.search;
      name = track.source.name;
    }
    if (!site) {
      site = sites.youtube.url;
      name = sites.youtube.name;
    }
    const watching = !site.includes('youtube') && track.source.isVideo;
    const words = (track.source.name === 'Twitch' && track.artist ? track.artist : `${track.artist} ${track.title}`).trim();
    if (!words) return null;
    let query = words;
    let url = site + encodeURIComponent(query);
    while (url.length > Constants.getMaxButtonUrlLength() && query.length > 1) {
      query = query.slice(0, Math.floor(query.length * 0.9)).trimEnd();
      url = site + encodeURIComponent(query);
    }
    const action = watching ? 'Смотреть на' : 'Искать на';
    return {label: Text.limit(`${action} ${name}`, 32), url};
  }

  /** The Rich Presence payload sent over the pipe. */
  static toRPC(activity) {
    const payload = {
      type: activity.type,
      instance: false,
      details: activity.details,
      state: activity.state,
      timestamps: activity.timestamps,
      assets: activity.assets ? {large_image: activity.assets.large_image, large_text: activity.assets.large_text} : undefined,
      buttons: activity.metadata && activity.metadata.button_urls && activity.metadata.button_urls.length
        ? [{label: activity.buttons[0], url: activity.metadata.button_urls[0]}]
        : undefined,
    };
    for (const key of Object.keys(payload)) {
      if (typeof payload[key] === 'undefined') delete payload[key];
    }
    if (payload.assets) {
      for (const key of Object.keys(payload.assets)) {
        if (!payload.assets[key]) delete payload.assets[key];
      }
      if (!Object.keys(payload.assets).length) delete payload.assets;
    }
    return payload;
  }
}

/* ------------------------------------------------------------------------ */
/* Plugin                                                                   */
/* ------------------------------------------------------------------------ */

class NowcastBridge {
  constructor(meta) {
    this.meta = meta || {name: Constants.getName(), version: Constants.getVersion()};
    this.settings = SettingsManager.getSettings();
    this.trackData = {};
    this.paused = false;
    this.startPlaying = 0;
    this.updateDataInterval = 0;
    this.imageTimer = 0;
    this.timeline = {key: null, start: 0, playing: false};
    this.sentKey = null;
    this.sentImage = null;
    this.sentPlaying = null;
    this.sentActivity = null;
    this.sentAt = 0;
  }

  getName() {
    return Constants.getName();
  }

  getDescription() {
    return "Rich Presence of what Windows is playing right now (system media sessions), ported from Nowcast.";
  }

  getVersion() {
    return Constants.getVersion();
  }

  getAuthor() {
    return 'nowcast-harness';
  }

  start() {
    this.settings = SettingsManager.initializeEmptySettings();
    this.initialize();
  }

  initialize() {
    this.updateDataInterval = setInterval(() => this.updateData(), 1000);
  }

  resume() {
    this.paused = false;
  }

  async pause() {
    if (this.paused) return;
    this.trackData = {};
    this.paused = true;
    this.sentKey = null;
    this.sentActivity = null;
    LocalActivity.clear();
    try {
      await RPCManager.setActivity(null);
    } catch (e) {
      BdApi.Logger.debug(Constants.getName(), 'Could not clear the presence', e);
    }
  }

  async stop() {
    clearInterval(this.updateDataInterval);
    clearTimeout(this.imageTimer);
    this.updateDataInterval = 0;
    this.imageTimer = 0;
    BdApi.Patcher.unpatchAll(Constants.getName());
    await this.pause();
  }

  async updateData() {
    if (!this.settings.enabled) {
      if (!this.paused) await this.pause();
      return;
    }
    let sessions;
    try {
      sessions = await Media.read({cover: this.settings.coverSource !== 'none'});
    } catch (e) {
      if (!this.bridgeWarned) {
        this.bridgeWarned = true;
        BdApi.Logger.error(Constants.getName(), 'Media sessions unavailable', e);
        BdApi.UI.showToast(`${Constants.getNotInstalled()} ${e.message || ''}`.trim(), {type: 'error'});
      }
      return;
    }
    this.bridgeWarned = false;

    const track = Media.pick(sessions, this.sentKey, this.settings);
    if (!track) {
      this.trackData = {};
      if (!this.paused) await this.pause();
      return;
    }
    const now = Date.now();
    const key = Media.keyOf(track);
    track.key = key;
    this.trackData = track;
    track.start = this.startFor(track, key, now);
    if (key !== this.sentKey && !this.timeline.graceTimer) {
      this.startPlaying = track.start || now;
    }
    this.resume();
    this.updateRichPresence();
  }

  /**
   * Nowcast Engine.StartFor: the start is worked out again only when the
   * player reports something new, so the clock does not creep with every poll.
   */
  startFor(track, key, now) {
    const measured = Media.startFor(track, now);
    const start = measured || (track.playing ? this.startPlaying || now : this.timeline.start);
    if (this.timeline.key !== key) {
      this.timeline = {key, start, playing: track.playing};
      return start;
    }
    if (this.timeline.playing !== track.playing) {
      this.timeline.playing = track.playing;
      this.timeline.start = start;
      return start;
    }
    if (!measured) return this.timeline.start;
    if (Math.abs(start - this.timeline.start) > 1500) this.timeline.start = start;
    return this.timeline.start;
  }

  async makeImage(track) {
    if (this.settings.coverSource === 'none') return null;
    if (!track.cover) return null;
    const cacheKey = `${track.app}|${track.artist}|${track.title}`;
    if (Covers._cache && Covers._cache.has(cacheKey)) return Covers._cache.get(cacheKey);
    let image = await Covers.prepare(`data:image/png;base64,${track.cover}`);
    if (this.settings.uploadUrl && this.settings.uploadToken) {
      image = (await this.upload(track.cover)) || image;
    }
    if (!Covers._cache) Covers._cache = new Map();
    if (Covers._cache.size > 16) Covers._cache.clear();
    Covers._cache.set(cacheKey, image);
    return image;
  }

  /** Optional: hand the cover to the original Nowcast image host. */
  async upload(base64) {
    try {
      const response = await BdApi.Net.fetch(this.settings.uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          Authorization: `Bearer ${this.settings.uploadToken}`,
        },
        body: Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
      });
      const text = (await response.text()).trim();
      return response.ok && /^https?:\/\/\S+\.(jpg|png|gif)$/i.test(text) ? text : null;
    } catch (e) {
      BdApi.Logger.debug(Constants.getName(), 'Cover upload failed', e);
      return null;
    }
  }

  async updateRichPresence() {
    const track = this.trackData;
    if (this.paused || !track || !track.key) return;
    const image = await this.makeImage(track);
    // The track may have changed while the cover was being prepared.
    if (this.trackData.key !== track.key) return;

    const activity = Activity.build(track, track.start, image);
    const key = track.key;
    const timing = this.timingChanged(track);
    const changed = key !== this.sentKey || track.playing !== this.sentPlaying || timing || image !== this.sentImage;
    if (!changed) return;
    const sinceSent = Date.now() - this.sentAt;
    if (sinceSent < Constants.getMinPresenceInterval() && key === this.sentKey) {
      clearTimeout(this.imageTimer);
      this.imageTimer = setTimeout(() => this.updateRichPresence(), Constants.getMinPresenceInterval() - sinceSent + 50);
      return;
    }
    try {
      LocalActivity.set(activity);
      await RPCManager.setActivity(Activity.toRPC(activity));
      this.sentAt = Date.now();
      this.sentKey = key;
      this.sentImage = image;
      this.sentPlaying = track.playing;
      this.sentActivity = activity;
      this.imageTimer = 0;
    } catch (e) {
      BdApi.Logger.warn(Constants.getName(), 'Could not send the presence', e);
    }
  }

  timingChanged(track) {
    if (!this.sentActivity) return true;
    const sent = this.sentActivity.timestamps;
    if (!track.start) return false;
    if (!sent) return true;
    return Math.abs((sent.start || 0) - track.start) > 3000 || Boolean(sent.end) !== Boolean(track.duration > 0);
  }

  getSettingsPanel() {
    const settings = this.settings;
    const panel = document.createElement('div');
    panel.style.cssText = 'color: var(--header-primary);font-size: 14px;line-height: 20px;max-width: 620px;padding-bottom: 16px;';
    const row = (label, hint, control) => {
      const wrapper = document.createElement('div');
      wrapper.style.marginBottom = '14px';
      const title = document.createElement('div');
      title.style.cssText = 'font-weight: 600;margin-bottom: 2px;';
      title.textContent = label;
      wrapper.appendChild(title);
      if (hint) {
        const description = document.createElement('div');
        description.style.cssText = 'color: var(--text-secondary);font-size: 13px;margin-bottom: 6px;';
        description.textContent = hint;
        wrapper.appendChild(description);
      }
      wrapper.appendChild(control);
      return wrapper;
    };
    const select = (value, options) => {
      const element = document.createElement('select');
      element.style.cssText = 'width: 260px;padding: 4px;border-radius: 4px;background: var(--input-background);color: var(--text-normal);';
      for (const [optionValue, optionLabel] of options) {
        const option = document.createElement('option');
        option.value = optionValue;
        option.textContent = optionLabel;
        if (String(optionValue) === String(value)) option.selected = true;
        element.appendChild(option);
      }
      return element;
    };
    const selectRow = (label, hint, key, options, map = (value) => value) => {
      const element = select(map(settings[key]), options);
      element.addEventListener('change', () => {
        settings[key] = map(element.value, true);
        SettingsManager.updateSettings(settings);
        this.settings = settings;
      });
      return row(label, hint, element);
    };
    const toggle = (value) => [['true', 'Включено'], ['false', 'Выключено']];
    const boolMap = (value, back) => (back ? value === 'true' : String(Boolean(value)));
    const inputRow = (label, hint, key, placeholder) => {
      const element = document.createElement('input');
      element.style.cssText = 'width: 260px;padding: 4px;border-radius: 4px;background: var(--input-background);color: var(--text-normal);border: none;';
      element.placeholder = placeholder || '';
      element.value = settings[key] || '';
      element.addEventListener('change', () => {
        settings[key] = element.value.trim();
        SettingsManager.updateSettings(settings);
        this.settings = settings;
      });
      return row(label, hint, element);
    };

    panel.appendChild(inputRow('Application ID', 'Empty: the shared Rich Presence application. Your own id (discord.com/developers/applications) makes the status read "Listening to <your app>".', 'clientId', '287878008372716550'));
    panel.appendChild(selectRow('Плагин', 'Turn the presence on or off without disabling the plugin.', 'enabled', toggle(), boolMap));
    panel.appendChild(selectRow('Кнопка поиска', 'Where the button leads. "Авто" follows the app that plays (YouTube for browsers).', 'searchService', [
      ['auto', 'Авто'],
      ['youtube', 'YouTube'],
      ['youtubeMusic', 'YouTube Music'],
      ['yandex', 'Яндекс Музыка'],
      ['spotify', 'Spotify'],
      ['soundcloud', 'SoundCloud'],
      ['vk', 'VK Музыка'],
      ['appleMusic', 'Apple Music'],
    ]));
    panel.appendChild(selectRow('Прогресс-бар', 'Show the elapsed time and the length, when the player reports them.', 'showProgress', toggle(), boolMap));
    panel.appendChild(selectRow('Альбом', 'Hide the album line under the cover.', 'hideAlbum', toggle(), boolMap));
    panel.appendChild(selectRow('Пауза', 'Keep the presence when playback is paused (marked as paused).', 'showPaused', toggle(), boolMap));
    panel.appendChild(selectRow('Кнопка в статусе', 'Add the search button to the activity.', 'button', toggle(), boolMap));
    panel.appendChild(selectRow('Обложка', 'Player: the picture the player gave Windows. None: no cover.', 'coverSource', [
      ['player', 'От плеера'],
      ['none', 'Без обложки'],
    ]));
    panel.appendChild(inputRow('Скрыть источники', 'Comma separated app names or ids never shown (spotify, chrome, telegram).', 'hideSources', 'spotify, telegram'));
    panel.appendChild(inputRow('Nowcast image host', 'Optional: upload covers to a host (the original Nowcast serves /upload with a Bearer token).', 'uploadUrl', 'https://'));
    panel.appendChild(inputRow('Host token', 'Bearer token for the image host.', 'uploadToken', 'token'));
    return panel;
  }
}

module.exports = NowcastBridge;
