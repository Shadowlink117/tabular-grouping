import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markLocalChanges, mergeClosed, mergeDisk, parseDisk, snapshot, TOMBSTONE_TTL, type Disk, type Local } from '../src/store.ts';

type G = { id: string; leafIds: string[] };
type C = { id: string; closedAt: number; updatedAt?: number; name: string };
type S = { a: number };

const disk = (over: Partial<Disk<G, C, S>> = {}): Disk<G, C, S> => ({
	version: 2,
	devices: {},
	closed: [],
	tombstones: {},
	settings: { a: 1 },
	settingsUpdatedAt: 0,
	...over,
});
const local = (over: Partial<Local<G, C, S>> = {}): Local<G, C, S> => ({
	deviceKey: 'pc',
	device: { name: 'PC', kind: 'desktop', updatedAt: 0, groups: [] },
	closed: [],
	tombstones: {},
	settings: { a: 1 },
	settingsUpdatedAt: 0,
	...over,
});

test('v1 data becomes legacy groups, closed and settings are kept', () => {
	const d = parseDisk<G, C, S>({ groups: [{ id: 'g', leafIds: ['x'] }], closed: [{ id: 'c', closedAt: 1, name: 'n' }], settings: { a: 5 } }, { a: 1 });
	assert.equal(d.version, 2);
	assert.deepEqual(d.legacyGroups, [{ id: 'g', leafIds: ['x'] }]);
	assert.equal(d.closed.length, 1);
	assert.deepEqual(d.settings, { a: 5 });
	assert.deepEqual(parseDisk<G, C, S>(null, { a: 1 }).devices, {});
});

test('each device only replaces its own open groups', () => {
	const phone = { name: 'Phone', kind: 'phone' as const, updatedAt: 5, groups: [{ id: 'p', leafIds: ['1'] }] };
	const out = mergeDisk(
		disk({ devices: { phone, pc: { name: 'PC', kind: 'desktop', updatedAt: 1, groups: [] } } }),
		local({ device: { name: 'PC', kind: 'desktop', updatedAt: 0, groups: [{ id: 'g', leafIds: ['a'] }] } }),
		100,
	);
	assert.deepEqual(out.devices.phone, phone);
	assert.deepEqual(out.devices.pc.groups, [{ id: 'g', leafIds: ['a'] }]);
	assert.equal(out.devices.pc.updatedAt, 100);
});

test('unchanged device keeps its timestamp (no write ping-pong)', () => {
	const pc = { name: 'PC', kind: 'desktop' as const, updatedAt: 7, groups: [] };
	const out = mergeDisk(disk({ devices: { pc } }), local({ device: { ...pc, updatedAt: 999 } }), 100);
	assert.equal(out.devices.pc.updatedAt, 7);
});

test('saved groups from both copies are combined, newest edit wins', () => {
	const a = { id: 'a', closedAt: 1, name: 'mine' };
	const b = { id: 'b', closedAt: 2, name: 'theirs' };
	const aOld = { id: 'a', closedAt: 1, updatedAt: 5, name: 'edited elsewhere' };
	assert.deepEqual(mergeClosed([a], [b, aOld], {}).map((c) => c.name), ['theirs', 'edited elsewhere']);
	assert.deepEqual(mergeClosed([{ ...a, updatedAt: 9 }], [aOld], {})[0].name, 'mine');
});

test('a deletion on one device is not undone by the other copy', () => {
	const c = { id: 'c', closedAt: 1, name: 'x' };
	const closed: C[] = [];
	const tomb: Record<string, number> = {};
	markLocalChanges(closed, snapshot([c]), tomb, 50); // deleted here since last sync
	assert.equal(tomb.c, 50);
	const out = mergeDisk(disk({ closed: [c] }), local({ closed, tombstones: tomb }), 60);
	assert.deepEqual(out.closed, []);
	assert.equal(out.tombstones.c, 50);
});

test('an entry recreated after its deletion survives', () => {
	const out = mergeClosed([{ id: 'c', closedAt: 80, name: 'again' }], [], { c: 50 });
	assert.equal(out.length, 1);
});

test('local edits get stamped so they beat the older copy', () => {
	const c = { id: 'c', closedAt: 1, name: 'x' };
	const synced = snapshot([c]);
	const edited: C[] = [{ ...c, name: 'y' }];
	markLocalChanges(edited, synced, {}, 70);
	assert.equal(edited[0].updatedAt, 70);
	const untouched: C[] = [{ ...c }];
	markLocalChanges(untouched, synced, {}, 70);
	assert.equal(untouched[0].updatedAt, undefined);
});

test('old tombstones expire', () => {
	const out = mergeDisk(disk({ tombstones: { old: 0, fresh: TOMBSTONE_TTL } }), local(), TOMBSTONE_TTL + 10);
	assert.deepEqual(Object.keys(out.tombstones), ['fresh']);
});

test('settings: the most recently changed copy wins', () => {
	assert.deepEqual(mergeDisk(disk({ settings: { a: 2 }, settingsUpdatedAt: 5 }), local({ settings: { a: 3 }, settingsUpdatedAt: 4 }), 9).settings, { a: 2 });
	assert.deepEqual(mergeDisk(disk({ settings: { a: 2 }, settingsUpdatedAt: 5 }), local({ settings: { a: 3 }, settingsUpdatedAt: 6 }), 9).settings, { a: 3 });
});

test('legacy groups disappear once any device claims them', () => {
	const g1 = { id: 'g1', leafIds: [] };
	const g2 = { id: 'g2', leafIds: [] };
	const out = mergeDisk(disk({ legacyGroups: [g1, g2] }), local({ legacyGroups: [g2] }), 1);
	assert.deepEqual(out.legacyGroups, [g2]);
	assert.equal('legacyGroups' in mergeDisk(disk({ legacyGroups: [g1] }), local({ legacyGroups: [] }), 1), false);
});

test('forgotten and long-unseen devices are dropped', () => {
	const d = (updatedAt: number) => ({ name: 'x', kind: 'phone' as const, updatedAt, groups: [] });
	const now = 200 * 24 * 60 * 60 * 1000;
	const out = mergeDisk(disk({ devices: { gone: d(0), forget: d(now), keep: d(now) } }), local({ forget: ['forget'] }), now);
	assert.deepEqual(Object.keys(out.devices).sort(), ['keep', 'pc']);
});
