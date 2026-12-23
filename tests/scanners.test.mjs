// End-to-end scanner tests on fake launcher data. Each sample entry stands for a rule that was worked out
// against real libraries (counts matching Steam, Epic and GOG Galaxy), so a change that breaks one fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanAll } from '../scan.mjs';
import { makeSteam, makeEpic, epicItem, makeGog, appInfoShard, makeEpicCache } from './fixtures.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'playdex-fixture-'));
const paths = {
  steam: path.join(tmp, 'Steam'),
  epic: path.join(tmp, 'Epic'),
  gog: path.join(tmp, 'GOG', 'galaxy-2.0.db'),
  galaxyExe: path.join(tmp, 'GOG', 'GalaxyClient.exe'),
};
const gogInstall = path.join(tmp, 'GOG Games', 'Fallout');

makeSteam(paths.steam, [
  { id: 100, name: 'Half Game', type: 'Game', installed: { size: 5e9 }, playtime: 600, lastPlayed: 1774886983 },
  { id: 101, name: 'Wallpaper App', type: 'Application' },          // Steam lists software too
  { id: 102, name: 'Half Game - Soundtrack', type: 'DLC' },         // DLC: not a game
  { id: 103, name: 'Steamworks Redist', type: 'Tool', installed: { size: 1e6 } }, // tool: not a game
  { id: 104, name: 'Delisted Classic', type: 'Game' },              // gone from the store, still owned
  { id: 105, name: 'Destiny Two', type: 'game' },                   // lowercase type, also on Epic
  { id: 106, name: 'Unknown App' },                                 // no appinfo entry: skipped
  { id: 107, name: 'Evicted Art', type: 'Game', inLibrary: false, opened: true }, // Steam cleared its art; still owned
]);

makeEpic(paths.epic, [
  epicItem('a1', 'Destiny Two™'),
  epicItem('a2', 'Apex Legends?', { description: 'You?re the legend' }), // Epic's broken ™ and ’
  epicItem('a3', 'Big Game: Extra Pack', { mainGameItem: { namespace: 'ns', id: 'a9' } }), // DLC
  epicItem('a4', 'Hogwarts-like Creator Kit', { categories: [{ path: 'engines' }, { path: 'applications' }] }),
  epicItem('a5', 'Unreal Engine', { categories: [{ path: 'engines' }, { path: 'engines/ue5' }] }),
  epicItem('a6', 'Twinmotion 2025', { categories: [{ path: 'software' }, { path: 'applications' }] }),
], [{ CatalogItemId: 'a2', InstallLocation: path.join(tmp, 'Epic Games', 'Apex'), InstallSize: 7e9 }]);

fs.mkdirSync(gogInstall, { recursive: true });
fs.writeFileSync(path.join(gogInstall, 'goggame-1.info'), '{}');
fs.writeFileSync(path.join(gogInstall, 'game.bin'), Buffer.alloc(4096));
fs.mkdirSync(path.dirname(paths.galaxyExe), { recursive: true });
fs.writeFileSync(paths.galaxyExe, '');
makeGog(paths.gog, [
  { key: 'gog_1', title: 'Fallout', minutes: 87, lastPlayed: '2024-12-15 07:22:03', installDir: gogInstall,
    summary: 'War never changes.', meta: { developers: ['Interplay'], releaseDate: 875664000 } },
  { key: 'gog_2', title: 'Fallout - Amazon Luna', visible: false },  // claim stub Galaxy hides
  { key: 'gog_3', title: 'Fallout - Bonus Content', dlc: true },     // DLC
  { key: 'gog_4', title: 'Ultimate DOOM, The', visible: false },     // superseded release Galaxy hides
  { key: 'gog_5', title: 'Mafia II' },
  { key: 'gog_6', title: 'Mafia II' },                               // same title twice in one store: counts once
  { key: 'gog_7', title: 'Mafia II (Classic)' },                     // a different product: counts
  { key: 'gog_8', title: 'Moved Game', installDir: tmp },            // folder without goggame-8.info: not verified
]);

const result = await scanAll(path.join(tmp, 'appdata'), paths);
const by = store => result.games.filter(g => g.store === store);
const titles = store => by(store).map(g => g.title).sort();
const find = title => result.games.find(g => g.title === title);

test('no scanner errors or notes on healthy data', () => {
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.notes, []);
});

test('Steam: games and applications, including delisted and art-evicted; no DLC, tools or unknown apps', () => {
  assert.deepEqual(titles('steam'), ['Delisted Classic', 'Destiny Two', 'Evicted Art', 'Half Game', 'Wallpaper App']);
});

test('Epic: games and creator kits; no DLC, Unreal Engine or Twinmotion; "?" damage repaired', () => {
  assert.deepEqual(titles('epic'), ['Apex Legends', 'Destiny Two™', 'Hogwarts-like Creator Kit']);
  assert.equal(find('Apex Legends').info.description, 'You’re the legend');
  assert.equal(find('Destiny Two™').info.description, undefined); // description that only repeats the title
});

test('GOG: Galaxy\'s own DLC/visibility flags; same title counted once; different editions kept', () => {
  assert.deepEqual(titles('gog'), ['Fallout', 'Mafia II', 'Mafia II (Classic)', 'Moved Game']);
});

test('install sizes and drives', () => {
  const root = path.parse(tmp).root;
  assert.equal(find('Half Game').size, 5e9);       // Steam: SizeOnDisk
  assert.equal(find('Apex Legends').size, 7e9);    // Epic: InstallSize
  assert.equal(find('Fallout').size, 4096 + 2);    // GOG: sum of the files in the install folder
  assert.equal(find('Half Game').drive, root);
  assert.equal(find('Mafia II').size, undefined);  // not installed
  // A GOG path that fails the install check is never walked or measured
  assert.equal(find('Moved Game').installed, true);
  assert.equal(find('Moved Game').size, undefined);
  assert.equal(find('Moved Game').drive, undefined);
  assert.deepEqual(result.drives.map(d => d.root), [root]);
  const { free = 0, total = 0 } = result.drives[0];
  assert.ok(free > 0 && total >= free);
});

test('installed state and launch commands', () => {
  assert.equal(find('Half Game').installed, true);
  assert.deepEqual(find('Half Game').launch.slice(1), ['steam://rungameid/100']);
  assert.deepEqual(find('Delisted Classic').launch.slice(1), ['steam://install/104']);
  assert.equal(find('Apex Legends').installed, true);
  assert.match(find('Apex Legends').launch[1], /^com\.epicgames\.launcher:\/\/apps\/nsa2%3Aa2%3AAppa2\?action=launch/);
  assert.deepEqual(find('Fallout').launch, [paths.galaxyExe, '/command=runGame', '/gameId=1', `/path=${gogInstall}`]);
  assert.deepEqual(find('Mafia II').launch.slice(1), [`goggalaxy://openGameView/${find('Mafia II').id.slice(4)}`]);
});

test('uninstall hands off to the store, for installed games only', () => {
  assert.deepEqual(find('Half Game').uninstall.slice(1), ['steam://uninstall/100']);
  assert.deepEqual(find('Apex Legends').uninstall.slice(1), ['com.epicgames.launcher://store/library']);
  assert.deepEqual(find('Fallout').uninstall.slice(1), ['goggalaxy://openGameView/gog_1']);
  assert.equal(find('Delisted Classic').uninstall, null);
  assert.equal(find('Mafia II').uninstall, null);
});

test('playtime: Steam and GOG known, Epic unknown', () => {
  assert.equal(find('Half Game').playtime, 600);
  assert.equal(find('Half Game').lastPlayed, 1774886983000);
  assert.equal(find('Delisted Classic').playtime, 0);          // tracked, never played
  assert.equal(find('Fallout').playtime, 87);
  assert.equal(find('Fallout').lastPlayed, Date.UTC(2024, 11, 15, 7, 22, 3));
  assert.equal(find('Apex Legends').playtime, null);           // Epic doesn't tell us
});

test('GOG details from Galaxy\'s database', () => {
  assert.equal(find('Fallout').info.description, 'War never changes.');
  assert.deepEqual(find('Fallout').info.developers, ['Interplay']);
});

test('cross-store duplicates', () => {
  assert.deepEqual(result.duplicates.map(d => d.games.map(g => g.store).sort()), [['epic', 'steam']]);
});

test('a missing launcher only affects its own store', async () => {
  const r = await scanAll(path.join(tmp, 'appdata'), { ...paths, epic: path.join(tmp, 'nope') });
  assert.equal(r.errors.epic, 'Epic Games Launcher not found');
  assert.equal(r.games.filter(g => g.store === 'steam').length, 5);
  assert.equal(r.games.filter(g => g.store === 'gog').length, 4);
});

test('Steam\'s sharded app cache is read in place of a stale appinfo.vdf', async () => {
  const steam = path.join(tmp, 'ShardedSteam');
  makeSteam(steam, [{ id: 200, name: 'Old Name', type: 'Game' }, { id: 201, name: 'Other', type: 'Game' }]);
  const dir = path.join(steam, 'appcache/appinfo');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'appinfo_00.vdf'), appInfoShard([[200, 'New Name', 'Game']]));
  fs.writeFileSync(path.join(dir, 'appinfo_01.vdf'), appInfoShard([[201, 'Other', 'Game']]));
  const r = await scanAll(path.join(tmp, 'appdata'), { ...paths, steam });
  assert.equal(r.errors.steam, undefined);
  assert.deepEqual(r.games.filter(g => g.store === 'steam').map(g => g.title), ['New Name', 'Other']);
});

test('the newer Epic launcher\'s cache is read in place of an old catcache.bin, for the latest account', async () => {
  const epicCache = path.join(tmp, 'eglv2');
  makeEpicCache(epicCache, 'aaaa', [{ item: epicItem('n9', 'Other Account Game'), appName: 'x' }]);
  const old = new Date(2020, 0, 1);
  fs.utimesSync(path.join(epicCache, 'cache/prod/account/aaaa/library-cache.json'), old, old);
  makeEpicCache(epicCache, 'bbbb', [
    { item: epicItem('n1', 'Who Is It?', { description: 'Can you tell?' }), appName: 'RealApp' },
    { item: epicItem('n2', 'Some DLC', { mainGameItem: { id: 'n1' } }), appName: 'Dlc' },
  ]);
  const r = await scanAll(path.join(tmp, 'appdata'), { ...paths, epicCache });
  const epic = r.games.filter(g => g.store === 'epic');
  assert.deepEqual(epic.map(g => g.title), ['Who Is It?']); // real question marks are kept
  assert.equal(epic[0].info.description, 'Can you tell?');
  assert.match(epic[0].launch[1], /nsn1%3An1%3ARealApp\?/);
  assert.equal(r.errors.epic, undefined);
});

test('a newer Epic launcher that has not loaded a library yet says so', async () => {
  const epicCache = path.join(tmp, 'eglv2-empty');
  fs.mkdirSync(epicCache);
  const r = await scanAll(path.join(tmp, 'appdata'), { ...paths, epic: path.join(tmp, 'nope'), epicCache });
  assert.match(r.errors.epic, /sign in/);
});

test('a broken config.json is reported and ignored', async () => {
  fs.mkdirSync(path.join(tmp, 'broken'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'broken', 'config.json'), '{ not json');
  const r = await scanAll(path.join(tmp, 'broken'), paths);
  assert.match(r.notes.join(' '), /config\.json is not valid JSON/);
  assert.equal(r.games.filter(g => g.store === 'steam').length, 5);
});

test('GOG install sizes are kept between scans until the folder changes', async () => {
  const size = async () => (await scanAll(path.join(tmp, 'appdata'), paths)).games.find(g => g.title === 'Fallout')?.size;
  fs.mkdirSync(path.join(gogInstall, 'data')); // a new entry at the top: the folder changed
  const before = await size();
  fs.writeFileSync(path.join(gogInstall, 'data', 'deep.bin'), Buffer.alloc(100)); // deeper inside: the kept size stays
  assert.equal(await size(), before);
  fs.writeFileSync(path.join(gogInstall, 'patch.bin'), Buffer.alloc(10)); // at the top again: measured again
  assert.equal(await size(), before + 100 + 10);
});
