// Pure group/tab-order reconciliation. No Obsidian imports so it can be unit tested in Node.
//
// After every layout change we look at the current tab order of each tab bar and decide
// how group membership should change, mimicking browser behaviour:
//  - a tab dragged away from its group leaves the group
//  - a tab dragged (or opened) between two tabs of an expanded group joins it
//  - a new tab opened right after a grouped tab it was opened from joins that group
//  - a tab dropped inside a collapsed group is pushed out to after the group
//  - a group lives in exactly one tab bar and is always contiguous

export interface TabBar {
	key: string;
	leafIds: string[]; // in visual order
}

export interface GroupMembers {
	id: string;
	leafIds: string[];
	collapsed: boolean;
}

export interface ReconcileInput {
	bars: TabBar[];
	groups: GroupMembers[];
	/** Leaf ids that existed at the previous reconcile. Ids not in here are new tabs. */
	known: Set<string>;
	/** The tab the user just dragged, if known. */
	movedId: string | null;
	/** The tab that was active before the newest tab became active. */
	openerId: string | null;
	joinNewTabs: boolean;
}

export interface Eviction {
	leafId: string;
	afterId: string;
}

export interface ReconcileResult {
	/** group id -> members in visual order. Groups with no members are omitted. */
	members: Map<string, string[]>;
	/** Tabs to move right after `afterId` (dropped into a collapsed group). Apply in order. */
	evictions: Eviction[];
}

interface Pos {
	bar: string;
	index: number;
}

export function reconcile(input: ReconcileInput): ReconcileResult {
	const pos = new Map<string, Pos>();
	const barByKey = new Map<string, TabBar>();
	for (const bar of input.bars) {
		barByKey.set(bar.key, bar);
		bar.leafIds.forEach((id, index) => pos.set(id, { bar: bar.key, index }));
	}

	// Working copy; drop dead leaves and duplicates (a leaf may only be in one group).
	const groupOf = new Map<string, string>();
	const groups = input.groups.map((g) => {
		const leafIds: string[] = [];
		for (const id of g.leafIds) {
			if (pos.has(id) && !groupOf.has(id)) {
				groupOf.set(id, g.id);
				leafIds.push(id);
			}
		}
		return { id: g.id, collapsed: g.collapsed, leafIds };
	});
	const byId = new Map(groups.map((g) => [g.id, g]));

	const remove = (gid: string, leafId: string) => {
		const g = byId.get(gid)!;
		g.leafIds = g.leafIds.filter((x) => x !== leafId);
		groupOf.delete(leafId);
	};
	const add = (gid: string, leafId: string) => {
		byId.get(gid)!.leafIds.push(leafId);
		groupOf.set(leafId, gid);
	};
	const idx = (id: string) => pos.get(id)!.index;
	const bar = (id: string) => pos.get(id)!.bar;

	const moved = input.movedId && pos.has(input.movedId) ? input.movedId : null;

	// 1. A group lives in one tab bar. Keep the bar holding most of its (non-moved) members.
	for (const g of groups) {
		const bars = new Set(g.leafIds.map(bar));
		if (bars.size <= 1) continue;
		const counts = new Map<string, number>();
		for (const id of g.leafIds) {
			const weight = id === moved ? 0 : 1;
			counts.set(bar(id), (counts.get(bar(id)) ?? 0) + weight);
		}
		let keep = '';
		let best = -1;
		for (const [b, c] of counts) {
			if (c > best) {
				best = c;
				keep = b;
			}
		}
		for (const id of [...g.leafIds]) if (bar(id) !== keep) remove(g.id, id);
	}

	// 2. A moved member that no longer touches any other member leaves its group.
	if (moved && groupOf.has(moved)) {
		const gid = groupOf.get(moved)!;
		const others = byId.get(gid)!.leafIds.filter((x) => x !== moved);
		const touching = others.some((o) => bar(o) === bar(moved) && Math.abs(idx(o) - idx(moved)) === 1);
		if (others.length > 0 && !touching) remove(gid, moved);
	}

	// 3. Moved or new non-member tabs may join a group.
	const evictions: Eviction[] = [];
	const candidates = new Set<string>();
	if (moved) candidates.add(moved);
	for (const b of input.bars) for (const id of b.leafIds) if (!input.known.has(id)) candidates.add(id);

	for (const c of candidates) {
		if (groupOf.has(c)) continue;
		const p = pos.get(c)!;
		for (const g of groups) {
			const mine = g.leafIds.filter((id) => bar(id) === p.bar).map(idx);
			if (mine.length === 0) continue;
			const min = Math.min(...mine);
			const max = Math.max(...mine);
			if (p.index > min && p.index < max) {
				if (g.collapsed) {
					const lastId = barByKey.get(p.bar)!.leafIds[max];
					evictions.push({ leafId: c, afterId: lastId });
				} else {
					add(g.id, c);
				}
				break;
			}
			const isNew = !input.known.has(c);
			if (
				isNew &&
				input.joinNewTabs &&
				!g.collapsed &&
				input.openerId !== null &&
				groupOf.get(input.openerId) === g.id &&
				p.index === max + 1
			) {
				add(g.id, c);
				break;
			}
		}
	}

	// 4. Enforce contiguity. Collapsed groups evict intruders; expanded groups keep their
	//    largest contiguous run and drop stragglers.
	const evicted = new Set(evictions.map((e) => e.leafId));
	for (const g of groups) {
		if (g.leafIds.length < 2) continue;
		const b = barByKey.get(bar(g.leafIds[0]))!;
		const members = new Set(g.leafIds);
		const sorted = g.leafIds.map(idx).sort((a, z) => a - z);
		const min = sorted[0];
		const max = sorted[sorted.length - 1];
		const intruders = b.leafIds.slice(min, max + 1).filter((id) => !members.has(id) && !evicted.has(id));
		if (intruders.length === 0) continue;

		if (g.collapsed) {
			const lastId = b.leafIds[max];
			// Insert in reverse so they end up in their original relative order.
			for (const id of [...intruders].reverse()) {
				evictions.push({ leafId: id, afterId: lastId });
				evicted.add(id);
			}
			continue;
		}

		const runs: string[][] = [];
		let run: string[] = [];
		for (let i = min; i <= max; i++) {
			const id = b.leafIds[i];
			if (members.has(id)) run.push(id);
			else if (run.length) {
				runs.push(run);
				run = [];
			}
		}
		if (run.length) runs.push(run);
		const keep = runs.reduce((a, r) => (r.length > a.length ? r : a), runs[0]);
		for (const id of g.leafIds) if (!keep.includes(id)) remove(g.id, id);
	}

	const members = new Map<string, string[]>();
	for (const g of groups) {
		if (g.leafIds.length === 0) continue;
		members.set(
			g.id,
			[...g.leafIds].sort((a, z) => idx(a) - idx(z)),
		);
	}
	return { members, evictions };
}
