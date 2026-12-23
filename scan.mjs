// Reads owned + installed games from each launcher's local files. No logins, read-only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Writable per-user folder for config.json + caches (the installed app folder is read-only). Set by scanAll().
let dataDir;
const dataFile = name => path.join(dataDir, name);
// Absolute paths, so a stray explorer.exe/reg.exe in the working folder can't be picked up instead.
const SYSTEM = process.env.SystemRoot ?? 'C:\\Windows';
const EXPLORER = path.join(SYSTEM, 'explorer.exe');

// ---------- launching ----------
// Launch data comes from launcher files that every Windows user on this PC can write
// (C:\ProgramData\Epic and \GOG.com), so it is untrusted: only exact, known URI shapes get through.
// No commas, quotes or spaces, which explorer.exe would otherwise parse as its own switches.
const SAFE_URIS = [
  /^steam:\/\/(rungameid|install|uninstall)\/\d+$/,
  /^com\.epicgames\.launcher:\/\/apps\/[\w-]+%3A[\w-]+%3A[\w-]+\?action=launch&silent=true$/,
  /^com\.epicgames\.launcher:\/\/store\/library$/, // Epic has no uninstall link: open its library, uninstall there
  /^goggalaxy:\/\/openGameView\/gog_\d+$/,
];

/** argv to run, or null if the URI isn't one we expect. */
export const uriLaunch = uri => (SAFE_URIS.some(re => re.test(uri)) ? [EXPLORER, uri] : null);

/** Run an installed GOG game through Galaxy (keeps cloud saves + playtime), or null if anything looks off. */
export function gogLaunch(galaxyExe, productId, dir) {
  if (!galaxyExe || !/^\d+$/.test(productId) || typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  // Every GOG install has this file; checking it rejects paths that don't point at this game's folder.
  if (!fs.existsSync(path.join(dir, `goggame-${productId}.info`))) return null;
  return [galaxyExe, '/command=runGame', `/gameId=${productId}`, `/path=${dir}`];
}

function regValue(key, name) {
  try {
    const out = execFileSync(path.join(SYSTEM, 'System32', 'reg.exe'), ['query', key, '/v', name],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.match(new RegExp(`${name}\\s+REG_SZ\\s+(.+)`))?.[1].trim();
  } catch { return undefined; }
}

// ---------- duplicate matching ----------

const SUFFIX = /\s*[-:–]?\s*(\(?(game of the year|goty|definitive|complete|enhanced|deluxe|digital deluxe|gold|ultimate|special|standard|anniversary)\s+edition\)?|(the\s+)?(final|director['’]?s)\s+cut|goty|amazon (prime|luna))$/;

export function normalize(title) {
  let t = title.toLowerCase().replace(/[™®©]/g, '').trim()
    .replace(/^(.+),\s*(the|a|an)$/, '$2 $1'); // catalog style: "Ultimate DOOM, The" -> "the ultimate doom"
  for (let prev; prev !== t; ) { prev = t; t = t.replace(SUFFIX, '').trim(); }
  return t.replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// One entry per game per store. GOG lists Amazon Prime/Luna giveaways next to the normal product
// ("Fallout" + "Fallout - Amazon Luna"), which otherwise counts the same game twice.
// Keep the installed copy, else one with a cover, else the plainest (shortest) title.
export function dedupeWithinStores(games) {
  const best = (a, b) => (+!!b.installed - +!!a.installed) || (+!!b.cover - +!!a.cover) || (a.title.length - b.title.length);
  return [...Map.groupBy(games, g => `${g.store}:${g.key}`).values()].map(list => list.sort(best)[0]);
}

// ponytail: exact match on normalized title; fuzzy matching if real libraries show misses
export function findDuplicates(games) {
  return [...Map.groupBy(games, g => g.key).values()]
    .filter(list => new Set(list.map(g => g.store)).size > 1)
    .map(list => ({ title: list[0].title, games: list }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

// ---------- Steam ----------

function readJson(file) {
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}; }
  catch { return null; } // corrupt file
}

// Steam's own app database: name + type ("Game", "DLC", "Application", "Tool"…) for every app it knows, including
// delisted ones the store API no longer returns. Binary KeyValues with key names in a string table. Two layouts:
// one appcache/appinfo.vdf (older clients, table at the end) or appcache/appinfo/appinfo_XX.vdf shards (table
// after a per-app index). Returns appid -> { name, type } for the `wanted` ids in this file.
export function parseAppInfo(buf, wanted) {
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x07564429 && magic !== 0x0756442a) throw new Error(`unsupported appinfo.vdf format 0x${magic.toString(16)}`);
  const sharded = magic === 0x0756442a;
  const cstr = pos => { // NUL-terminated string -> [text, next position]
    const end = buf.indexOf(0, pos);
    if (end < 0) throw new Error('appinfo.vdf: truncated string');
    return [buf.toString('utf8', pos, end), end + 1];
  };
  // Shard header: …, app count at 16, index size at 20, string count at 24, string table size at 28; index from 44.
  const tableAt = sharded ? 44 + buf.readUInt32LE(20) : Number(buf.readBigUInt64LE(8));
  const strings = [];
  for (let n = buf.readUInt32LE(sharded ? 24 : tableAt), p = sharded ? tableAt : tableAt + 4, s; n--; ) { [s, p] = cstr(p); strings.push(s); }

  // Object.create(null): keys come from a file that may be writable by other users, so no __proto__ tricks.
  const readKV = pos => {
    const read = () => {
      const obj = Object.create(null);
      for (;;) {
        const type = buf[pos++];
        if (type === 0x08) return obj;
        const key = strings[buf.readUInt32LE(pos)];
        pos += 4;
        if (type === 0x00) obj[key] = read();
        else if (type === 0x01) [obj[key], pos] = cstr(pos);
        else if (type === 0x02 || type === 0x03 || type === 0x04 || type === 0x06) pos += 4; // int32/float/ptr/color
        else if (type === 0x07 || type === 0x0a) pos += 8;                                   // uint64/int64
        else throw new Error(`appinfo.vdf: unknown value type ${type}`);
      }
    };
    return read();
  };

  const apps = new Map();
  const add = (appid, pos) => {
    const common = readKV(pos).appinfo?.common;
    if (common) apps.set(appid, { name: common.name, type: common.type });
  };
  if (sharded) {
    const dataAt = tableAt + buf.readUInt32LE(28);
    for (let i = 0, n = buf.readUInt32LE(16); i < n; i++) {
      const entry = 44 + i * 80; // appid, offset into the data, size, then metadata we don't need
      const appid = String(buf.readUInt32LE(entry));
      if (!wanted.has(appid)) continue;
      const at = dataAt + buf.readUInt32LE(entry + 4);
      if (at + buf.readUInt32LE(entry + 8) > buf.length) throw new Error('appinfo.vdf: truncated shard');
      add(appid, at + 20); // a 20-byte hash comes before the KeyValues
    }
    return apps;
  }
  // Entry: appid, size, then 60 bytes of header (state, update time, token, 2 hashes, change number), then KeyValues.
  for (let off = 16; off < tableAt; ) {
    const appid = String(buf.readUInt32LE(off));
    if (appid === '0') break;
    const size = buf.readUInt32LE(off + 4);
    if (wanted.has(appid)) add(appid, off + 68);
    off += 8 + size;
  }
  return apps;
}

/** appid -> { size (bytes), dir } for every app installed in any Steam library folder. */
function steamInstalled(root) {
  const vdf = fs.readFileSync(path.join(root, 'steamapps/libraryfolders.vdf'), 'utf8');
  const installed = new Map();
  for (const [, lib] of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
    const dir = path.join(lib.replace(/\\\\/g, '\\'), 'steamapps');
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter(f => /^appmanifest_\d+\.acf$/.test(f))) {
      const app = vdfGet(parseVdf(fs.readFileSync(path.join(dir, f), 'utf8')), 'AppState') ?? {};
      const appid = vdfGet(app, 'appid');
      if (!/^\d+$/.test(appid ?? '')) continue;
      installed.set(appid, { size: bytes(vdfGet(app, 'SizeOnDisk')), dir: path.join(dir, 'common', String(vdfGet(app, 'installdir') ?? '')) });
    }
  }
  return installed;
}

const bytes = v => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);

/** Drive root ("D:\") of an install folder, for the disk space view. */
const driveOf = dir => (typeof dir === 'string' && path.isAbsolute(dir) ? path.parse(dir).root : undefined);

/** Total size of the files under a folder (GOG doesn't record install sizes). undefined if unreadable. */
function folderSize(dir) {
  try {
    let total = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
      if (e.isFile()) total += fs.statSync(path.join(e.parentPath, e.name)).size;
    }
    return total;
  } catch { return undefined; }
}

// GOG sizes kept between scans: an auto-refresh rescans on every return to the window, and walking every file of
// every install each time can stall it. Recomputed when the folder's or its goggame-<id>.info's change time moves,
// as when files are added to or removed from the top of the folder (an install, an uninstall) or the .info is rewritten.
// ponytail: a patch that only changes files deeper inside keeps the old size until Playdex restarts
const gogSizes = new Map(); // folder -> { stamp, size }
function gogFolderSize(dir, productId) {
  const stamp = [dir, path.join(dir, `goggame-${productId}.info`)].map(f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join();
  if (gogSizes.get(dir)?.stamp !== stamp) gogSizes.set(dir, { stamp, size: folderSize(dir) });
  return gogSizes.get(dir).size;
}

// Steam ID of the most recently logged-in account in config/loginusers.vdf (first one if none is marked).
export function parseLoginUsers(vdf) {
  const users = [...vdf.matchAll(/"(\d{17})"\s*\{([^}]*)\}/g)];
  return (users.find(([, , body]) => /"mostrecent"\s+"1"/i.test(body)) ?? users[0])?.[1];
}

// Exact owned list (appid -> name) via the official Web API. Key from https://steamcommunity.com/dev/apikey
async function steamOwnedViaApi(root, { steamApiKey, steamId }) {
  if (!/^[0-9a-f]{32}$/i.test(steamApiKey)) throw new Error("steamApiKey in config.json doesn't look like a Steam key (32 letters/digits)");
  steamId ??= parseLoginUsers(fs.readFileSync(path.join(root, 'config/loginusers.vdf'), 'utf8'));
  if (!/^\d{17}$/.test(steamId)) throw new Error('no valid Steam ID; add "steamId" (17 digits) to config.json');
  const r = await fetch('https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/'
    + `?key=${steamApiKey}&steamid=${steamId}&include_appinfo=1&include_played_free_games=1`,
    { signal: AbortSignal.timeout(15000) });
  if (r.status === 401 || r.status === 403) throw new Error('key was rejected');
  if (!r.ok) throw new Error(`Steam returned HTTP ${r.status}`);
  const games = (await r.json()).response?.games;
  if (!games) throw new Error('no games returned; check steamId');
  return new Map(games.map(g => [String(g.appid), g.name]));
}

// Newer Steam clients use the shard folder and drop appinfo.vdf, so a leftover one would be stale.
function readAppInfo(root, wanted) {
  const dir = path.join(root, 'appcache/appinfo');
  const shards = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^appinfo_[0-9a-f]{2}\.vdf$/i.test(f)) : [];
  const files = shards.length ? shards.map(f => path.join(dir, f)) : [path.join(root, 'appcache/appinfo.vdf')];
  return new Map(files.flatMap(f => [...parseAppInfo(fs.readFileSync(f), wanted)]));
}

// Without a key: Steam keeps a library-art folder per app in your library (appcache/librarycache), but it clears
// that cache and refills it only as you browse. So also read the account's own librarycache, a file per app you've
// opened, which it keeps. Together they match Steam's library; appinfo.vdf says which apps are games.
// ponytail: an owned game missing from both (art evicted, never opened) is missed; the Web API key is exact.
function steamOwnedFromCache(root, installed, userDir) {
  const appIds = dir => (dir && fs.existsSync(dir) ? fs.readdirSync(dir).map(n => n.match(/^\d+/)?.[0]).filter(Boolean) : []);
  const ids = [...new Set([...installed.keys(), ...appIds(path.join(root, 'appcache/librarycache')),
    ...appIds(userDir && path.join(userDir, 'config/librarycache'))])];
  const info = readAppInfo(root, new Set(ids));
  return new Map(ids
    // Same as Steam's library list: games and applications (e.g. Wallpaper Engine); no DLC, tools or configs
    .filter(id => ['game', 'application'].includes(info.get(id)?.type?.toLowerCase()))
    .map(id => [id, info.get(id).name]));
}

/** Text KeyValues (.vdf/.acf): "key" "value" pairs and "key" { … } blocks. Object.create(null): file data. */
export function parseVdf(text) {
  const root = Object.create(null), stack = [root];
  let key = null;
  for (const [, str, brace] of text.matchAll(/"((?:[^"\\]|\\.)*)"|([{}])/g)) {
    const top = stack.at(-1);
    if (brace === '{') { const obj = Object.create(null); if (key != null) top[key] = obj; stack.push(obj); key = null; }
    else if (brace === '}') { if (stack.length > 1) stack.pop(); key = null; }
    else if (key == null) key = str;
    else { top[key] = str.replace(/\\(.)/g, '$1'); key = null; }
  }
  return root;
}

// Steam writes keys with varying case ("Valve" vs "valve").
const vdfGet = (obj, ...keys) =>
  keys.reduce((o, k) => (o ? Object.entries(o).find(([name]) => name.toLowerCase() === k.toLowerCase())?.[1] : undefined), obj);

/** appid -> { playtime (minutes), lastPlayed (ms) } from a user's config/localconfig.vdf. */
export function steamPlaytimes(localconfig) {
  const apps = vdfGet(parseVdf(localconfig), 'UserLocalConfigStore', 'Software', 'Valve', 'Steam', 'apps') ?? {};
  const num = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  return new Map(Object.entries(apps).filter(([id]) => /^\d+$/.test(id)).map(([id, a]) => [id, {
    playtime: num(vdfGet(a, 'Playtime')),
    lastPlayed: num(vdfGet(a, 'LastPlayed')) * 1000 || undefined,
  }]));
}

// The account's own data (playtime, its librarycache) lives in userdata/<account id>.
function steamUserDir(root, steamId) {
  const dirs = fs.readdirSync(path.join(root, 'userdata')).filter(d => /^\d+$/.test(d));
  const account = steamId && /^\d{17}$/.test(steamId) ? String(BigInt(steamId) - 76561197960265728n) : undefined;
  const dir = account && dirs.includes(account) ? account : dirs.length === 1 ? dirs[0] : null;
  if (!dir) throw new Error('several Steam accounts on this PC; add "steamId" to config.json');
  return path.join(root, 'userdata', dir);
}

async function scanSteam(notes, root) {
  const installed = steamInstalled(root);
  let config = readJson(dataFile('config.json'));
  if (!config) { notes.push('config.json is not valid JSON, so it was ignored.'); config = {}; }
  let owned;
  if (config.steamApiKey) {
    try { owned = await steamOwnedViaApi(root, config); }
    catch (e) { notes.push(`Steam API: ${e.message}. Using Steam's local cache instead.`); }
  }
  /** @type {Map<string, { playtime: number, lastPlayed: number | undefined }> | null} */
  let times = null; // null = unknown, so the app shows nothing rather than "Not played"
  let userDir;
  try {
    const loginusers = path.join(root, 'config/loginusers.vdf');
    userDir = steamUserDir(root, config.steamId ?? (fs.existsSync(loginusers) ? parseLoginUsers(fs.readFileSync(loginusers, 'utf8')) : undefined));
    times = steamPlaytimes(fs.readFileSync(path.join(userDir, 'config/localconfig.vdf'), 'utf8'));
  } catch (e) { notes.push(`Steam playtime unavailable: ${e.message}.`); }
  owned ??= steamOwnedFromCache(root, installed, userDir);
  const art = `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps`;
  return [...owned].map(([id, title]) => ({
    id: `steam:${id}`, store: 'steam', title, installed: installed.has(id),
    size: installed.get(id)?.size, drive: driveOf(installed.get(id)?.dir),
    playtime: times ? (times.get(id)?.playtime ?? 0) : null, lastPlayed: times?.get(id)?.lastPlayed,
    cover: `${art}/${id}/library_600x900.jpg`,
    fallback: `${art}/${id}/header.jpg`,
    hero: `${art}/${id}/library_hero.jpg`, // wide art behind the details window
    launch: uriLaunch(installed.has(id) ? `steam://rungameid/${id}` : `steam://install/${id}`),
    uninstall: installed.has(id) ? uriLaunch(`steam://uninstall/${id}`) : null, // Steam asks to confirm
  }));
}

// ---------- Epic ----------

// The newer per-user launcher (com.epicgames.eglv2): the account's library names what is owned, a shared catalog cache
// describes it. Returns entries shaped like catcache.bin's, or null if that launcher hasn't saved a library here.
function epicLibrary(notes, dir) {
  const accounts = dir && path.join(dir, 'cache/prod/account');
  if (!accounts || !fs.existsSync(accounts)) return null;
  const latest = fs.readdirSync(accounts).map(a => path.join(accounts, a, 'library-cache.json'))
    .filter(f => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!latest || !fs.existsSync(path.join(dir, 'cache/prod/catalog-cache.json'))) return null;
  const json = f => JSON.parse(fs.readFileSync(f, 'utf8')).items;
  const library = json(latest), catalog = json(path.join(dir, 'cache/prod/catalog-cache.json'));
  if (!Array.isArray(library) || !catalog) throw new Error('Epic library cache is in a format Playdex does not know');
  const owned = library.filter(l => l.owned !== false);
  const known = owned.filter(l => catalog[l.appId?.itemId]?.item);
  if (known.length < owned.length) notes.push(`Epic: ${owned.length - known.length} games have no details yet; open the Epic launcher to load them.`);
  return known.map(l => ({ ...catalog[l.appId.itemId].item, title: l.title, releaseInfo: [{ appId: l.appId.appName }] }));
}

function scanEpic(notes, base, cacheDir) {
  const installed = new Map(); // catalog item id -> { size, dir }
  const manifests = path.join(base, 'Manifests');
  if (fs.existsSync(manifests)) {
    for (const f of fs.readdirSync(manifests).filter(f => f.endsWith('.item'))) {
      const m = JSON.parse(fs.readFileSync(path.join(manifests, f), 'utf8'));
      installed.set(m.CatalogItemId, { size: bytes(m.InstallSize), dir: m.InstallLocation });
    }
  }
  // ponytail: installs come only from the old launcher's Manifests; where the newer one records them is unknown until
  // there is an installed game to look at, so those show as not installed.
  const cached = epicLibrary(notes, cacheDir);
  const legacy = !cached;
  // Older launchers: catcache.bin = base64 JSON of the catalog entries for your library
  const catcache = path.join(base, 'Catalog/catcache.bin');
  if (legacy && !fs.existsSync(catcache)) {
    throw new Error(fs.existsSync(base) || (cacheDir && fs.existsSync(cacheDir))
      ? 'Epic library not loaded yet; open the Epic launcher and sign in' : 'Epic Games Launcher not found');
  }
  const catalog = cached ?? JSON.parse(Buffer.from(fs.readFileSync(catcache, 'utf8'), 'base64').toString('utf8'));
  return catalog
    // Same as Epic's Library tab: games plus creator/mod kits (filed as engines + applications, e.g.
    // "Hogwarts Legacy Creator Kit"). Not DLC (has a main game), Unreal Engine (engines only) or Twinmotion (software).
    .filter(i => {
      const cats = new Set(i.categories?.map(c => c.path));
      return !i.mainGameItem?.id && (cats.has('games') || (cats.has('engines') && cats.has('applications')));
    })
    .map(i => {
      const img = ['DieselGameBoxTall', 'DieselGameBox', 'Thumbnail'].map(t => i.keyImages?.find(k => k.type === t)).find(Boolean);
      // Same "?" damage inside words: "You?re" -> "You’re". Many entries only repeat the title; skip those.
      const description = legacy ? i.description?.replace(/(?<=\w)\?(?=\w)/g, '’').replace(/(?<=\w)\?(?=[\s:.,]|$)/g, '') : i.description;
      return {
        info: { description: description && description !== i.title ? description : undefined,
          developers: i.developer ? [i.developer] : undefined },
        // Epic's cache stores ™/® as a literal "?" ("Apex Legends?"), so drop "?" glued to the end of a word
        // ponytail: also eats a real trailing "?" in a title; rare enough to ignore
        id: `epic:${i.id}`, store: 'epic', title: legacy ? i.title.replace(/(?<=\w)\?(?=[\s:]|$)/g, '') : i.title, installed: installed.has(i.id),
        size: installed.get(i.id)?.size, drive: driveOf(installed.get(i.id)?.dir),
        playtime: null, // not read yet
        cover: img && `${img.url}?w=360&h=480&resize=1`,
        launch: uriLaunch(`com.epicgames.launcher://apps/${i.namespace}%3A${i.id}%3A${i.releaseInfo?.[0]?.appId}?action=launch&silent=true`),
        uninstall: installed.has(i.id) ? uriLaunch('com.epicgames.launcher://store/library') : null,
      };
    });
}

// ---------- GOG ----------

function scanGog(notes, src, galaxyExe) {
  if (!fs.existsSync(src)) throw new Error('GOG Galaxy not found');
  // Copy first: Galaxy keeps the live DB open, and SQLite on Windows fails on very long paths.
  const tmp = path.join(os.tmpdir(), 'playdex-gog');
  fs.mkdirSync(tmp, { recursive: true });
  for (const ext of ['', '-wal', '-shm']) {
    if (fs.existsSync(src + ext)) fs.copyFileSync(src + ext, path.join(tmp, 'galaxy-2.0.db' + ext));
  }
  const db = new DatabaseSync(path.join(tmp, 'galaxy-2.0.db'));
  try {
    const piece = type => `(select value from GamePieces where releaseKey = lr.releaseKey
      and gamePieceTypeId = (select id from GamePieceTypes where type = '${type}'))`;
    const exe = galaxyExe && fs.existsSync(galaxyExe) ? galaxyExe : null;
    const installed = new Map(db.prepare('select productId, installationPath from InstalledBaseProducts').all()
      .map(r => [`gog_${r.productId}`, r.installationPath]));
    // Galaxy's own flags decide what its "Owned games" list shows: no DLC, nothing it hides (Amazon Prime/Luna
    // claim stubs, bundle entries, superseded releases like "Ultimate DOOM, The"). Same count as Galaxy.
    // Optional pieces: a malformed one (the DB is writable by other users) must not break the whole scan.
    const json = s => { try { return JSON.parse(s) ?? {}; } catch { return {}; } };
    /** @typedef {{ key: string, title: string, images: string, summary: string, meta: string, minutes: number, lastPlayed: string }} GogRow */
    return /** @type {GogRow[]} */ (db.prepare(`select lr.releaseKey as key, ${piece('title')} as title, ${piece('originalImages')} as images,
      ${piece('summary')} as summary, ${piece('meta')} as meta,
      (select max(minutesInGame) from GameTimes where releaseKey = lr.releaseKey) as minutes,
      (select max(lastPlayedDate) from LastPlayedDates where gameReleaseKey = lr.releaseKey) as lastPlayed
      from (select distinct l.releaseKey from LibraryReleases l join ReleaseProperties p on p.releaseKey = l.releaseKey
            where l.releaseKey like 'gog_%' and p.isDlc = 0 and p.isVisibleInLibrary = 1) lr`).all())
      .filter(r => r.title)
      .map(r => {
        // Size only for a folder that passes the launch check: a tampered path can't make us walk a whole drive.
        const dir = installed.get(r.key);
        const verified = dir != null && gogLaunch('x', r.key.slice(4), dir) != null;
        return {
        id: `gog:${r.key}`, store: 'gog', title: JSON.parse(r.title).title, installed: installed.has(r.key),
        size: verified ? gogFolderSize(dir, r.key.slice(4)) : undefined, drive: verified ? driveOf(dir) : undefined,
        playtime: Number.isFinite(r.minutes) && r.minutes > 0 ? r.minutes : 0,
        // "2024-12-15 07:22:03" (UTC); unparseable -> unknown
        lastPlayed: Date.parse(String(r.lastPlayed ?? '').replace(' ', 'T') + 'Z') || undefined,
        cover: json(r.images).verticalCover ?? undefined,
        info: (({ developers, publishers, genres, releaseDate }) => ({
          description: json(r.summary).summary || undefined, developers, publishers, genres,
          released: releaseDate // same style as Steam's dates: "23 Mar, 2000"
            ? new Date(releaseDate * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/ (\d{4})$/, ', $1')
            : undefined,
        }))(json(r.meta)),
        // installed: run it directly; otherwise (or if the install looks wrong) open its page in Galaxy to install
        launch: (installed.has(r.key) && gogLaunch(exe, r.key.slice(4), installed.get(r.key)))
          || uriLaunch(`goggalaxy://openGameView/${r.key}`),
        // Galaxy's game page, not the folder's unins000.exe: that path comes from a DB other users can write.
        uninstall: installed.has(r.key) ? uriLaunch(`goggalaxy://openGameView/${r.key}`) : null,
        };
      });
  } finally { db.close(); }
}

// ---------- all ----------

/**
 * Where each launcher keeps its data on this PC. Tests pass their own sample folders instead.
 * @returns {{ steam: string, epic: string, epicCache?: string, gog: string, galaxyExe?: string }}
 */
export function defaultPaths() {
  const galaxyDir = regValue('HKLM\\SOFTWARE\\WOW6432Node\\GOG.com\\GalaxyClient\\paths', 'client');
  return {
    steam: regValue('HKCU\\Software\\Valve\\Steam', 'SteamPath') ?? 'C:/Program Files (x86)/Steam',
    epic: 'C:/ProgramData/Epic/EpicGamesLauncher/Data',
    epicCache: regValue('HKCU\\Software\\Epic Games\\EpicGamesLauncher', 'AppDataPath')
      ?? path.join(os.homedir(), 'AppData/Local/com.epicgames.eglv2'),
    gog: 'C:/ProgramData/GOG.com/Galaxy/storage/galaxy-2.0.db',
    // HKLM is admin-only, so the Galaxy exe location is trusted (unlike Galaxy's database).
    galaxyExe: galaxyDir && path.join(galaxyDir, 'GalaxyClient.exe'),
  };
}

export async function scanAll(dir, paths = defaultPaths()) {
  dataDir = dir;
  const games = [], errors = {}, notes = [];
  const scans = {
    steam: () => scanSteam(notes, paths.steam),
    epic: () => scanEpic(notes, paths.epic, paths.epicCache),
    gog: () => scanGog(notes, paths.gog, paths.galaxyExe),
  };
  for (const [store, scan] of Object.entries(scans)) {
    try { games.push(...await scan()); } catch (e) { errors[store] = e.message; }
  }
  for (const g of games) g.key = normalize(g.title);
  const unique = dedupeWithinStores(games).sort((a, b) => a.title.localeCompare(b.title));
  // Free space for each drive that has installed games.
  const drives = [...new Set(unique.map(g => g.installed && g.drive).filter(Boolean))].sort().map(root => {
    try { const s = fs.statfsSync(root); return { root, free: s.bavail * s.bsize, total: s.blocks * s.bsize }; }
    catch { return { root }; }
  });
  return { games: unique, duplicates: findDuplicates(unique), drives, errors, notes };
}
