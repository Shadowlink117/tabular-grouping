import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, type ReconcileInput } from '../src/reconcile.ts';

function run(over: Partial<ReconcileInput> & Pick<ReconcileInput, 'bars' | 'groups'>) {
	const all = over.bars.flatMap((b) => b.leafIds);
	return reconcile({
		known: new Set(all),
		movedId: null,
		openerId: null,
		joinNewTabs: true,
		...over,
	});
}

const g = (id: string, leafIds: string[], collapsed = false) => ({ id, leafIds, collapsed });

test('stable layout keeps groups as they are', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['a', 'b', 'c', 'd'] }], groups: [g('G', ['b', 'c'])] });
	assert.deepEqual(r.members.get('G'), ['b', 'c']);
	assert.deepEqual(r.evictions, []);
});

test('closed tabs are pruned and empty groups disappear', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['a'] }], groups: [g('G', ['x', 'y']), g('H', ['a', 'z'])] });
	assert.equal(r.members.has('G'), false);
	assert.deepEqual(r.members.get('H'), ['a']);
});

test('dragging a member away from the group removes it', () => {
	// was a [b c] d -> user drags b to the end
	const r = run({ bars: [{ key: 'm', leafIds: ['a', 'c', 'd', 'b'] }], groups: [g('G', ['b', 'c'])], movedId: 'b' });
	assert.deepEqual(r.members.get('G'), ['c']);
});

test('reordering inside the group keeps membership', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['a', 'c', 'b', 'd'] }], groups: [g('G', ['b', 'c'])], movedId: 'b' });
	assert.deepEqual(r.members.get('G'), ['c', 'b']);
});

test('dragging a tab between two members joins the group', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['b', 'd', 'c', 'a'] }], groups: [g('G', ['b', 'c'])], movedId: 'd' });
	assert.deepEqual(r.members.get('G'), ['b', 'd', 'c']);
});

test('dragging a tab into the middle of a collapsed group evicts it after the group', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['b', 'd', 'c', 'a'] }], groups: [g('G', ['b', 'c'], true)], movedId: 'd' });
	assert.deepEqual(r.members.get('G'), ['b', 'c']);
	assert.deepEqual(r.evictions, [{ leafId: 'd', afterId: 'c' }]);
});

test('new tab opened from the last grouped tab joins the group', () => {
	const r = run({
		bars: [{ key: 'm', leafIds: ['a', 'b', 'c', 'n', 'd'] }],
		groups: [g('G', ['b', 'c'])],
		known: new Set(['a', 'b', 'c', 'd']),
		openerId: 'c',
	});
	assert.deepEqual(r.members.get('G'), ['b', 'c', 'n']);
});

test('new tab is not added when the setting is off or opener is outside the group', () => {
	const base = {
		bars: [{ key: 'm', leafIds: ['a', 'b', 'c', 'n'] }],
		groups: [g('G', ['b', 'c'])],
		known: new Set(['a', 'b', 'c']),
	};
	assert.deepEqual(run({ ...base, openerId: 'c', joinNewTabs: false }).members.get('G'), ['b', 'c']);
	assert.deepEqual(run({ ...base, openerId: 'a' }).members.get('G'), ['b', 'c']);
});

test('new tab opened in the middle of a group always joins', () => {
	const r = run({
		bars: [{ key: 'm', leafIds: ['b', 'n', 'c'] }],
		groups: [g('G', ['b', 'c'])],
		known: new Set(['b', 'c']),
		joinNewTabs: false,
	});
	assert.deepEqual(r.members.get('G'), ['b', 'n', 'c']);
});

test('member dragged into another tab bar leaves the group', () => {
	const r = run({
		bars: [
			{ key: 'm', leafIds: ['a', 'b'] },
			{ key: 's', leafIds: ['c'] },
		],
		groups: [g('G', ['a', 'b', 'c'])],
		movedId: 'c',
	});
	assert.deepEqual(r.members.get('G'), ['a', 'b']);
});

test('unattributed split keeps the largest contiguous run', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['a', 'x', 'b', 'c'] }], groups: [g('G', ['a', 'b', 'c'])] });
	assert.deepEqual(r.members.get('G'), ['b', 'c']);
});

test('a leaf listed in two groups stays only in the first', () => {
	const r = run({ bars: [{ key: 'm', leafIds: ['a', 'b'] }], groups: [g('G', ['a']), g('H', ['a', 'b'])] });
	assert.deepEqual(r.members.get('G'), ['a']);
	assert.deepEqual(r.members.get('H'), ['b']);
});
