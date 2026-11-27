// What we keep in data.json, and how copies from different devices are merged.
// No Obsidian imports so it can be unit tested in Node.
//
// The vault (and with it data.json) is synced between devices (Obsidian Sync, Syncthing, iCloud...),
// but every device has its own open tabs (desktop uses workspace.json, mobile workspace-mobile.json).
// So:
//  - open groups are stored per device: each device only ever writes its own section;
//  - saved / recently closed groups are shared: entries are merged by id, the newest edit wins, and
//    deletions are remembered as tombstones so a deleted entry doesn't come back from another copy.

export interface Stamped {
	id: string;
	closedAt: number;
	/** Last time any device changed this entry. */
	updatedAt?: number;
}

export interface DeviceRecord<G> {
	name: string;
	kind: 'desktop' | 'tablet' | 'phone';
	/** Last time this device's open groups changed. */
	updatedAt: number;
	groups: G[];
}

export interface Disk<G, C extends Stamped, S> {
	version: 2;
	devices: Record<string, DeviceRecord<G>>;
	closed: C[];
	/** id -> when it was deleted. */
	tombstones: Record<string, number>;
	settings: S;
	settingsUpdatedAt: number;
	/** Open groups from the single-device format (v1), not yet claimed by the device they belong to. */
	legacyGroups?: G[];
}

export interface Local<G, C extends Stamped, S> {
	deviceKey: string;
	device: DeviceRecord<G>;
	closed: C[];
	tombstones: Record<string, number>;
	settings: S;
	settingsUpdatedAt: number;
	/** What this device still considers unclaimed legacy groups (undefined = none). */
	legacyGroups?: G[];
	/** Device sections to drop (user chose "Forget device"). */
	forget?: string[];
}

export const TOMBSTONE_TTL = 30 * 24 * 60 * 60 * 1000;
export const DEVICE_TTL = 90 * 24 * 60 * 60 * 1000;

const stamp = (c: Stamped) => c.updatedAt ?? c.closedAt;

/** Read whatever is on disk (v1, v2 or nothing) into the v2 shape. */
export function parseDisk<G extends { id: string }, C extends Stamped, S>(raw: unknown, defaults: S): Disk<G, C, S> {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const settings = { ...defaults, ...((r.settings as Partial<S>) ?? {}) } as S;
	const closed = Array.isArray(r.closed) ? (r.closed as C[]) : [];
	if (r.version === 2) {
		return {
			version: 2,
			devices: (r.devices as Disk<G, C, S>['devices']) ?? {},
			closed,
			tombstones: (r.tombstones as Record<string, number>) ?? {},
			settings,
			settingsUpdatedAt: typeof r.settingsUpdatedAt === 'number' ? r.settingsUpdatedAt : 0,
			...(Array.isArray(r.legacyGroups) && r.legacyGroups.length ? { legacyGroups: r.legacyGroups as G[] } : {}),
		};
	}
	const legacy = Array.isArray(r.groups) ? (r.groups as G[]) : [];
	return {
		version: 2,
		devices: {},
		closed,
		tombstones: {},
		settings,
		settingsUpdatedAt: 0,
		...(legacy.length ? { legacyGroups: legacy } : {}),
	};
}

/** Fingerprint of an entry, ignoring its edit stamp. */
const fingerprint = (c: Stamped) => {
	const { updatedAt: _u, ...rest } = c;
	return JSON.stringify(rest);
};

/** Fingerprints of the saved entries as last synced, to spot local edits/deletions later. */
export function snapshot(closed: Stamped[]): Map<string, string> {
	return new Map(closed.map((c) => [c.id, fingerprint(c)]));
}

/** Stamp entries edited since the last sync and record deletions as tombstones (mutates). */
export function markLocalChanges(
	closed: Stamped[],
	synced: Map<string, string>,
	tombstones: Record<string, number>,
	now: number,
): void {
	const ids = new Set(closed.map((c) => c.id));
	for (const id of synced.keys()) if (!ids.has(id)) tombstones[id] = Math.max(tombstones[id] ?? 0, now);
	for (const c of closed) if (synced.get(c.id) !== fingerprint(c)) c.updatedAt = now;
}

export function mergeTombstones(a: Record<string, number>, b: Record<string, number>, now: number): Record<string, number> {
	const out: Record<string, number> = {};
	for (const src of [a, b]) {
		for (const [id, t] of Object.entries(src)) {
			if (now - t > TOMBSTONE_TTL) continue;
			out[id] = Math.max(out[id] ?? 0, t);
		}
	}
	return out;
}

/** Union by id; the newer edit wins (ties go to `local`); tombstoned entries are dropped. Newest first. */
export function mergeClosed<C extends Stamped>(local: C[], remote: C[], tombstones: Record<string, number>): C[] {
	const byId = new Map<string, C>();
	for (const c of [...local, ...remote]) {
		const prev = byId.get(c.id);
		if (!prev || stamp(c) > stamp(prev)) byId.set(c.id, c);
	}
	return [...byId.values()]
		.filter((c) => !((tombstones[c.id] ?? -1) >= stamp(c)))
		.sort((x, y) => y.closedAt - x.closedAt);
}

/** Merge this device's state into what is on disk. The result is what should be written. */
export function mergeDisk<G extends { id: string }, C extends Stamped, S>(
	disk: Disk<G, C, S>,
	local: Local<G, C, S>,
	now: number,
): Disk<G, C, S> {
	const tombstones = mergeTombstones(local.tombstones, disk.tombstones, now);
	const closed = mergeClosed(local.closed, disk.closed, tombstones);

	const devices: Record<string, DeviceRecord<G>> = {};
	const forget = new Set(local.forget ?? []);
	for (const [key, d] of Object.entries(disk.devices)) {
		if (key === local.deviceKey || forget.has(key) || now - d.updatedAt > DEVICE_TTL) continue;
		devices[key] = d;
	}
	const prev = disk.devices[local.deviceKey];
	const same =
		prev && JSON.stringify({ ...prev, updatedAt: 0 }) === JSON.stringify({ ...local.device, updatedAt: 0 });
	devices[local.deviceKey] = { ...local.device, updatedAt: same ? prev.updatedAt : now };

	const settingsMine = local.settingsUpdatedAt >= disk.settingsUpdatedAt;

	// A legacy group stays unclaimed only while neither copy has claimed it.
	let legacyGroups: G[] | undefined;
	if (disk.legacyGroups && local.legacyGroups) {
		const mine = new Set(local.legacyGroups.map((g) => g.id));
		legacyGroups = disk.legacyGroups.filter((g) => mine.has(g.id));
	}

	return {
		version: 2,
		devices,
		closed,
		tombstones,
		settings: settingsMine ? local.settings : disk.settings,
		settingsUpdatedAt: Math.max(local.settingsUpdatedAt, disk.settingsUpdatedAt),
		...(legacyGroups?.length ? { legacyGroups } : {}),
	};
}
