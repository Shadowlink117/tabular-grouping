import {
	App,
	Menu,
	MenuItem,
	Modal,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	type SettingDefinitionItem,
	SuggestModal,
	ViewState,
	WorkspaceLeaf,
	WorkspaceTabs,
	setIcon,
	type EventRef,
} from 'obsidian';
import { reconcile } from './reconcile';
import { markLocalChanges, mergeDisk, parseDisk, snapshot, type DeviceRecord, type Disk } from './store';
import { PhoneSwitcher, onLongPress } from './switcher';

// ---------------------------------------------------------------------------
// Types

const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] as const;
type GroupColor = (typeof COLORS)[number];

interface TabGroup {
	id: string;
	name: string;
	color: GroupColor;
	collapsed: boolean;
	/** Leaf ids in tab order. Obsidian keeps leaf ids stable across restarts. */
	leafIds: string[];
	/** Auto-saved state of each member tab (leaf id -> tab), so tabs closed by accident can come back. */
	cache?: Record<string, SavedTab>;
	/** Opened from another device's group with this id. */
	origin?: string;
}

interface SavedTab {
	title: string;
	state: ViewState;
	eState?: unknown;
}

interface ClosedGroup {
	id: string;
	name: string;
	color: GroupColor;
	closedAt: number;
	tabs: SavedTab[];
	/** Where the group lived, so it reopens there. Older saves have none (= main area). */
	where?: Where;
	/** Auto-saved because the tabs were closed outside the plugin (accident, Close all, window closed...). */
	auto?: boolean;
	/** The group these tabs came from; restoring puts them back into it if it still exists. */
	fromGroupId?: string;
	/** Last edit (any device); used to merge copies of data.json synced between devices. */
	updatedAt?: number;
}

type Where = 'main' | 'left' | 'right';

interface Settings {
	joinNewTabs: boolean;
	editOnCreate: boolean;
	maxClosed: number;
	autoSaveClosed: boolean;
}

/** In-memory view. On disk, `groups` lives in this device's section (see store.ts). */
interface PluginData {
	groups: TabGroup[];
	closed: ClosedGroup[];
	settings: Settings;
}
type DiskData = Disk<TabGroup, ClosedGroup, Settings>;
type Device = DeviceRecord<TabGroup>;

const DEFAULT_SETTINGS: Settings = {
	joinNewTabs: true,
	editOnCreate: true,
	maxClosed: 30,
	autoSaveClosed: true,
};

const MAX_AUTO = 20;
const AUTO_MERGE_MS = 60_000;
const AUTO_EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

// Undocumented Obsidian internals we rely on (verified against Obsidian 1.x).
interface TabsParent {
	id?: string;
	type: string;
	children: Leaf[];
	currentTab: number;
	isStacked?: boolean;
	insertChild(index: number, leaf: Leaf): void;
	removeChild(leaf: Leaf): void;
	selectTab(leaf: Leaf): void;
}
type Leaf = WorkspaceLeaf & {
	id: string;
	tabHeaderEl: HTMLElement;
	parent: TabsParent;
};

interface Bar {
	key: string;
	parent: TabsParent;
	leaves: Leaf[];
}

const COLOR_VARS: Record<GroupColor, string> = {
	grey: 'var(--color-base-50)',
	blue: 'var(--color-blue)',
	red: 'var(--color-red)',
	yellow: 'var(--color-yellow)',
	green: 'var(--color-green)',
	pink: 'var(--color-pink)',
	purple: 'var(--color-purple)',
	cyan: 'var(--color-cyan)',
	orange: 'var(--color-orange)',
};

const MEMBER_CLASSES = ['tg-member', 'tg-first', 'tg-last', 'tg-hidden'];

const randomId = () => Math.random().toString(36).slice(2, 10);
const label = (g: { name: string }) => g.name || 'Unnamed group';

// ---------------------------------------------------------------------------
// Plugin

export default class TabGroupsPlugin extends Plugin {
	data!: PluginData;

	private ready = false;
	private unloaded = false;
	private rendering = false;
	private frame: number | null = null;
	private barButtons = new Map<TabsParent, { btn: HTMLElement; saved: HTMLElement }>();
	private chipByGroup = new Map<string, HTMLElement>();
	private painted = new Set<Leaf>();
	private known = new Set<string>();
	private parentKeys = new WeakMap<object, string>();
	private movedId: string | null = null;
	private lastActive: string | null = null;
	private prevActive: string | null = null;

	// --- sync between devices (see store.ts)
	deviceKey = '';
	/** Open groups of the other devices sharing this vault. */
	others: Record<string, Device> = {};
	private tombstones: Record<string, number> = {};
	private synced = new Map<string, string>();
	private settingsUpdatedAt = 0;
	private legacyGroups: TabGroup[] | undefined;
	private forget: string[] = [];
	private saving: Promise<void> = Promise.resolve();
	private switcher: PhoneSwitcher | null = null;

	/**
	 * Save soon, but not on a timer: changes made in the same tick are written together, right after.
	 * A 400ms debounce lost the last change whenever the app reloaded or (on phones) was killed
	 * in the background before it fired, so groups came back collapsed/expanded the old way.
	 */
	private savePending = false;
	private requestSave = () => {
		if (this.savePending) return;
		this.savePending = true;
		queueMicrotask(() => {
			this.savePending = false;
			void this.persist();
		});
	};

	async onload() {
		this.deviceKey = this.loadDeviceKey();
		const disk = parseDisk<TabGroup, ClosedGroup, Settings>(await this.loadData(), DEFAULT_SETTINGS);
		this.data = {
			groups: disk.devices[this.deviceKey]?.groups ?? [],
			closed: disk.closed,
			settings: disk.settings,
		};
		this.adopt(disk);

		this.addSettingTab(new TabGroupsSettingTab(this.app, this));
		this.addRibbonIcon('group', 'Tab groups', (evt) => this.showGroupsMenu(evt));
		this.registerCommands();
		this.patchTabCycling();

		this.registerEvent(this.app.workspace.on('layout-change', () => this.scheduleRender()));
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => this.onActiveLeafChange(leaf as Leaf | null)),
		);
		this.patchTabHeaderMenu();
		this.patchTabDisplay();

		this.watchDrags(activeDocument);
		this.registerEvent(this.app.workspace.on('window-open', (_w, win) => this.watchDrags(win.document)));

		this.app.workspace.onLayoutReady(() => {
			this.claimLegacyGroups();
			this.trimAuto();
			this.ready = true;
			this.known = new Set(this.allLeaves().map((l) => l.id));
			// The tab restored as active at startup wasn't "opened" by the user: don't let it expand
			// its group (on phones you often collapse the group you're in, then the app restarts).
			this.lastActive = this.currentLeaf()?.id ?? null;
			if (Platform.isMobile) {
				const sw = new PhoneSwitcher(this.switcherHost());
				if (sw.start((this.app as unknown as { mobileTabSwitcher?: unknown }).mobileTabSwitcher)) this.switcher = sw;
			}
			this.render();
		});
	}

	onunload() {
		// Stop drawing for good: the final save below must not repaint after we've cleaned up.
		this.ready = false;
		this.unloaded = true;
		if (this.frame !== null) window.cancelAnimationFrame(this.frame);
		this.frame = null;
		this.switcher?.stop();
		this.clearPaint();
		// Flush one last save so a quick quit/reload never loses a change.
		void this.persist();
	}

	/** Phone layout right now (Obsidian switches between phone and tablet layout on rotate/resize). */
	isPhone(): boolean {
		return activeDocument.body.hasClass('is-phone');
	}

	// -------------------------------------------------------------------------
	// Storage, shared between devices

	/** Stable id for this install (per vault), plus desktop/mobile since those keep separate tabs. */
	private loadDeviceKey(): string {
		const KEY = 'tab-groups-device-id';
		let id: string | null = null;
		try {
			id = (this.app.loadLocalStorage(KEY) as string | null) ?? null;
			if (!id) {
				id = randomId() + randomId();
				this.app.saveLocalStorage(KEY, id);
			}
		} catch {
			id = 'default';
		}
		return `${id}-${Platform.isMobile ? 'mobile' : 'desktop'}`;
	}

	get deviceName(): string {
		try {
			const saved = this.app.loadLocalStorage('tab-groups-device-name') as string | null;
			if (saved) return saved;
		} catch {
			/* ignore */
		}
		const p = Platform as typeof Platform & { isIosApp?: boolean; isAndroidApp?: boolean };
		if (p.isIosApp) return Platform.isPhone ? 'iPhone' : 'iPad';
		if (p.isAndroidApp) return Platform.isPhone ? 'Android phone' : 'Android tablet';
		if (Platform.isPhone) return 'Phone';
		if (Platform.isTablet) return 'Tablet';
		if (Platform.isMacOS) return 'Mac';
		if (Platform.isWin) return 'Windows PC';
		if (Platform.isLinux) return 'Linux PC';
		return 'Computer';
	}

	set deviceName(name: string) {
		this.app.saveLocalStorage('tab-groups-device-name', name.trim() || null);
		this.requestSave();
	}

	private get deviceKind(): Device['kind'] {
		return Platform.isPhone ? 'phone' : Platform.isTablet ? 'tablet' : 'desktop';
	}

	/** Take what's shared (saved groups, settings, other devices) from a merged copy. */
	private adopt(merged: DiskData) {
		this.data.closed = merged.closed;
		Object.assign(this.data.settings, merged.settings);
		this.settingsUpdatedAt = merged.settingsUpdatedAt;
		this.tombstones = merged.tombstones;
		this.legacyGroups = merged.legacyGroups;
		this.others = Object.fromEntries(Object.entries(merged.devices).filter(([k]) => k !== this.deviceKey));
		this.synced = snapshot(merged.closed);
	}

	/** Read data.json, merge in this device's state, write it back if anything changed. */
	persist(): Promise<void> {
		this.saving = this.saving
			.then(async () => {
				const raw: unknown = await this.loadData();
				const disk = parseDisk<TabGroup, ClosedGroup, Settings>(raw, DEFAULT_SETTINGS);
				const now = Date.now();
				markLocalChanges(this.data.closed, this.synced, this.tombstones, now);
				const merged = mergeDisk(
					disk,
					{
						deviceKey: this.deviceKey,
						device: { name: this.deviceName, kind: this.deviceKind, updatedAt: now, groups: this.data.groups },
						closed: this.data.closed,
						tombstones: this.tombstones,
						settings: this.data.settings,
						settingsUpdatedAt: this.settingsUpdatedAt,
						legacyGroups: this.legacyGroups,
						forget: this.forget,
					},
					now,
				);
				this.adopt(merged);
				this.forget = [];
				if (JSON.stringify(merged) !== JSON.stringify(raw)) await this.saveData(merged);
				if (!this.unloaded) this.scheduleRender();
			})
			.catch((e) => console.error('[tabular-grouping] saving failed', e));
		return this.saving;
	}

	/** data.json changed on disk: another device synced (Obsidian Sync, Syncthing...). */
	async onExternalSettingsChange() {
		await this.persist();
	}

	/** Mark settings as changed here so they win over older copies from other devices. */
	settingsChanged() {
		this.settingsUpdatedAt = Date.now();
		this.commit();
	}

	forgetDevice(key: string) {
		delete this.others[key];
		this.forget.push(key);
		this.requestSave();
	}

	/**
	 * Groups saved by the single-device version belong to whichever device has their tabs.
	 * Claim the ones whose tabs exist here; leave the rest for the other device.
	 */
	private claimLegacyGroups() {
		if (!this.legacyGroups?.length) return;
		const mine = this.legacyGroups.filter((g) => g.leafIds.some((id) => this.leaf(id)));
		if (!mine.length) return;
		for (const g of mine) if (!this.data.groups.some((x) => x.id === g.id)) this.data.groups.push(g);
		this.legacyGroups = this.legacyGroups.filter((g) => !mine.includes(g));
		this.requestSave();
	}

	// -------------------------------------------------------------------------
	// Leaf / bar helpers

	/** Any real tab: main area, pop-out windows and the sidebars (plugin panels included). */
	isTab(leaf: WorkspaceLeaf | null): leaf is Leaf {
		const l = leaf as Leaf | null;
		return !!l && l.parent?.type === 'tabs' && !!l.tabHeaderEl;
	}

	whereOf(leaf: WorkspaceLeaf): Where {
		const root = leaf.getRoot();
		const ws = this.app.workspace;
		return root === ws.leftSplit ? 'left' : root === ws.rightSplit ? 'right' : 'main';
	}

	private allLeaves(): Leaf[] {
		const out: Leaf[] = [];
		this.app.workspace.iterateAllLeaves((l) => {
			if (this.isTab(l)) out.push(l);
		});
		return out;
	}

	private collectBars(): Bar[] {
		const bars = new Map<TabsParent, Bar>();
		for (const leaf of this.allLeaves()) {
			const parent = leaf.parent;
			if (!bars.has(parent)) {
				bars.set(parent, { key: this.keyOf(parent), parent, leaves: parent.children.filter((c) => c.tabHeaderEl) });
			}
		}
		return [...bars.values()];
	}

	private keyOf(parent: TabsParent): string {
		let key = this.parentKeys.get(parent);
		if (!key) {
			key = parent.id ?? randomId();
			this.parentKeys.set(parent, key);
		}
		return key;
	}

	private leaf(id: string): Leaf | null {
		return this.app.workspace.getLeafById(id) as Leaf | null;
	}

	private members(g: TabGroup): Leaf[] {
		return g.leafIds.map((id) => this.leaf(id)).filter((l): l is Leaf => !!l);
	}

	groupOf(leaf: WorkspaceLeaf | null): TabGroup | undefined {
		if (!leaf) return undefined;
		const id = (leaf as Leaf).id;
		return this.data.groups.find((g) => g.leafIds.includes(id));
	}

	private activeMainLeaf(): Leaf | null {
		return this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit) as Leaf | null;
	}

	/** Leaf the user is working in, if it is in the main area. */
	private currentLeaf(): Leaf | null {
		const ws = this.app.workspace;
		// `activeLeaf` is deprecated in the API typings but still the only way to read the focused leaf
		// without also picking sidebars; it is read defensively and may be undefined.
		const active = (ws as unknown as { activeLeaf?: Leaf | null }).activeLeaf ?? null;
		if (this.isTab(active)) return active;
		return this.activeMainLeaf();
	}

	private moveAfter(leaf: Leaf, after: Leaf): boolean {
		const parent = after.parent;
		if (leaf === after || leaf.parent !== parent) return false;
		const wasCurrent = parent.children[parent.currentTab] === leaf;
		parent.removeChild(leaf);
		parent.insertChild(parent.children.indexOf(after) + 1, leaf);
		if (wasCurrent) parent.selectTab(leaf);
		this.app.workspace.requestSaveLayout();
		return true;
	}

	/** Move `leaves` (in order) so they sit right before `anchor`, or at the end when anchor is null. */
	private moveBlockBefore(leaves: Leaf[], anchor: Leaf | null) {
		const parent = leaves[0]?.parent;
		if (!parent || leaves.some((l) => l.parent !== parent) || (anchor && leaves.includes(anchor))) return;
		const current = parent.children[parent.currentTab];
		for (const leaf of leaves) {
			parent.removeChild(leaf);
			const i = anchor ? parent.children.indexOf(anchor) : parent.children.length;
			parent.insertChild(i, leaf);
		}
		if (current) parent.selectTab(current);
		this.app.workspace.requestSaveLayout();
	}

	/**
	 * Add our items to a tab's right-click menu. Obsidian's `leaf-menu` event only fires for the
	 * tab currently shown in its bar, so instead we wrap WorkspaceLeaf#onOpenTabHeaderMenu and
	 * catch the Menu it builds via Menu.forEvent. Falls back to `leaf-menu` if those internals move.
	 */
	private patchTabHeaderMenu() {
		const addItems = (menu: Menu, leaf: Leaf) => this.addLeafMenuItems(menu, leaf);
		const leafProto = WorkspaceLeaf.prototype as unknown as {
			onOpenTabHeaderMenu?: (this: Leaf, ...args: unknown[]) => unknown;
		};
		const MenuCls = Menu as unknown as { forEvent?: (...args: unknown[]) => Menu };
		const origOpen = leafProto.onOpenTabHeaderMenu;
		const origForEvent = MenuCls.forEvent;

		if (typeof origOpen !== 'function' || typeof origForEvent !== 'function') {
			this.registerEvent(
				(
					this.app.workspace as unknown as {
						on(name: 'leaf-menu', cb: (menu: Menu, leaf: Leaf) => void): EventRef;
					}
				).on('leaf-menu', addItems),
			);
			return;
		}

		let captured: Menu | null = null;
		let capturing = false;
		MenuCls.forEvent = function (this: unknown, ...args: unknown[]) {
			const menu = origForEvent.apply(this, args);
			if (capturing && !captured) captured = menu;
			return menu;
		};
		leafProto.onOpenTabHeaderMenu = function (this: Leaf, ...args: unknown[]) {
			capturing = true;
			captured = null;
			try {
				return origOpen.apply(this, args);
			} finally {
				capturing = false;
				if (captured) addItems(captured, this);
				captured = null;
			}
		};
		this.register(() => {
			leafProto.onOpenTabHeaderMenu = origOpen;
			MenuCls.forEvent = origForEvent;
		});
	}

	/**
	 * Obsidian's WorkspaceTabs#updateTabDisplay (runs on every tab switch) reconciles the tab bar and
	 * replaces anything that isn't one of its tab headers (our chips) with a copy that shrinks and
	 * fades out: a "ghost". So we lift our chips out for the duration of that call and put them
	 * straight back afterwards; Obsidian never sees them and nothing animates.
	 */
	private patchTabDisplay() {
		const chips = () => this.chipByGroup.values();
		const rerender = () => this.scheduleRender();
		const proto = WorkspaceTabs.prototype as unknown as {
			updateTabDisplay?: (this: { tabsInnerEl?: HTMLElement }, ...args: unknown[]) => unknown;
		};
		const orig = proto.updateTabDisplay;
		if (typeof orig !== 'function') return;
		proto.updateTabDisplay = function (this: { tabsInnerEl?: HTMLElement }, ...args: unknown[]) {
			const inner = this.tabsInnerEl;
			const stash: [HTMLElement, Element | null][] = [];
			if (inner) {
				for (const chip of chips()) {
					if (chip.parentElement !== inner) continue;
					stash.push([chip, chip.nextElementSibling]);
					chip.remove();
				}
			}
			try {
				return orig.apply(this, args);
			} finally {
				let lost = false;
				for (const [chip, next] of stash) {
					if (inner && next && next.parentElement === inner) inner.insertBefore(chip, next);
					else lost = true;
				}
				if (lost) rerender();
			}
		};
		this.register(() => {
			proto.updateTabDisplay = orig;
		});
	}

	/** Make Ctrl+Tab / Ctrl+Shift+Tab skip tabs hidden in collapsed groups, like browsers. */
	private patchTabCycling() {
		type Cmd = { checkCallback?: (checking: boolean) => boolean | void };
		const commands = (this.app as unknown as { commands?: { commands?: Record<string, Cmd> } }).commands?.commands;
		for (const [id, dir] of [
			['workspace:next-tab', 1],
			['workspace:previous-tab', -1],
		] as const) {
			const cmd = commands?.[id];
			const orig = cmd?.checkCallback;
			if (!cmd || typeof orig !== 'function') continue;
			cmd.checkCallback = (checking: boolean) => {
				const leaf = this.currentLeaf();
				const parent = leaf?.parent;
				const hasHidden = parent?.children.some((l) => this.groupOf(l)?.collapsed);
				if (checking || !leaf || !parent || !hasHidden) return orig.call(cmd, checking);
				const n = parent.children.length;
				let i = parent.children.indexOf(leaf);
				for (let step = 0; step < n; step++) {
					i = (i + dir + n) % n;
					const next = parent.children[i];
					if (!this.groupOf(next)?.collapsed) {
						this.app.workspace.setActiveLeaf(next, { focus: true });
						return true;
					}
				}
				return true;
			};
			this.register(() => {
				cmd.checkCallback = orig;
			});
		}
	}

	// -------------------------------------------------------------------------
	// Events

	private watchDrags(doc: Document) {
		const capture = (evt: Event) => {
			const header = (evt.target as HTMLElement | null)?.closest?.('.workspace-tab-header');
			if (!header) return;
			const leaf = this.allLeaves().find((l) => l.tabHeaderEl === header);
			if (leaf) this.movedId = leaf.id;
		};
		this.registerDomEvent(doc, 'mousedown', capture, true);
		this.registerDomEvent(
			doc,
			'dragstart',
			(evt) => {
				capture(evt);
				const header = (evt.target as HTMLElement | null)?.closest?.('.workspace-tab-header');
				this.draggingLeaf = header ? (this.allLeaves().find((l) => l.tabHeaderEl === header) ?? null) : null;
			},
			true,
		);

		// Dragging a tab: light up the group it would join, and remember the drop position.
		const tabContainer = (evt: DragEvent) =>
			(evt.target as HTMLElement | null)?.closest?.('.workspace-tab-header-container') as HTMLElement | null;
		this.registerDomEvent(
			doc,
			'dragover',
			(evt) => {
				const leaf = this.draggingLeaf;
				if (!leaf || this.draggingGroup) return;
				const container = tabContainer(evt);
				const g = container ? this.groupAtX(container, evt.clientX, leaf) : null;
				this.setHoverChip(g ? (this.chipByGroup.get(g.id) ?? null) : null);
			},
			true,
		);
		this.registerDomEvent(
			doc,
			'drop',
			(evt) => {
				const leaf = this.draggingLeaf;
				this.setHoverChip(null);
				if (!leaf || this.draggingGroup) return;
				const container = tabContainer(evt);
				if (!container) return; // dropped into a pane/split: normal rules apply
				const g = this.groupAtX(container, evt.clientX, leaf);
				this.dropHint = { leafId: leaf.id, groupId: g?.id ?? null };
				this.scheduleRender();
			},
			true,
		);

		// Dragging a group chip moves the whole group. Obsidian's own drop handlers ignore
		// drags it didn't start, so we handle dragover/drop for chips at the document level.
		this.registerDomEvent(doc, 'dragover', (evt) => {
			if (!this.draggingGroup) return;
			// Capture phase + stopPropagation: Obsidian never sees our group drags.
			evt.stopPropagation();
			const target = this.groupDropTarget(evt);
			this.clearDropMarker();
			if (!target) return;
			evt.preventDefault();
			if (evt.dataTransfer) evt.dataTransfer.dropEffect = 'move';
			this.showDropIndicator(evt, target);
		}, true);
		this.registerDomEvent(doc, 'drop', (evt) => {
			const g = this.draggingGroup;
			if (!g) return;
			evt.stopPropagation();
			evt.preventDefault();
			const target = this.groupDropTarget(evt);
			this.endGroupDrag();
			if (!target) return;
			this.moveBlockBefore(this.members(g), target.anchor);
			this.commit();
		}, true);
		this.registerDomEvent(doc, 'dragend', () => {
			this.draggingLeaf = null;
			this.setHoverChip(null);
			this.endGroupDrag();
		});
	}

	private draggingLeaf: Leaf | null = null;
	/** Set on drop of a tab: which group (or none) the drop position was inside. Applied on the next render. */
	private dropHint: { leafId: string; groupId: string | null } | null = null;
	private hoverChip: HTMLElement | null = null;

	/**
	 * The expanded group in this tab bar whose span (chip → last tab) contains x, if any.
	 * Collapsed groups only count over their chip (which the chip's own drop handler covers).
	 */
	private groupAtX(container: HTMLElement, x: number, dragged: Leaf): TabGroup | null {
		for (const g of this.data.groups) {
			if (g.collapsed) continue;
			const chip = this.chipByGroup.get(g.id);
			if (!chip || !container.contains(chip)) continue;
			const visible = this.members(g).filter((l) => l !== dragged && !l.tabHeaderEl.hasClass('tg-hidden'));
			const lastEl = visible.length ? visible[visible.length - 1].tabHeaderEl : chip;
			const left = chip.getBoundingClientRect().left;
			const r = lastEl.getBoundingClientRect();
			// The last tab's right quarter counts as "after the group", so you can still drop just past it.
			const right = lastEl === chip ? r.right : r.right - r.width * 0.25;
			if (x >= left && x <= right) return g;
		}
		return null;
	}

	private setHoverChip(chip: HTMLElement | null) {
		if (this.hoverChip === chip) return;
		this.hoverChip?.removeClass('is-drop-target');
		this.hoverChip = chip;
		chip?.addClass('is-drop-target');
	}
	private draggingGroup: TabGroup | null = null;
	private dropMarker: HTMLElement | null = null;

	private dragManager(): { showOverlay?(doc: Document, rect: DOMRectInit): void; hideOverlay?(): void } | null {
		return (this.app as unknown as { dragManager?: ReturnType<TabGroupsPlugin['dragManager']> }).dragManager ?? null;
	}

	/** Same thin insertion bar Obsidian shows when you drag a tab, placed between tabs. */
	private showDropIndicator(evt: DragEvent, target: { anchor: Leaf | null; lastEl: HTMLElement | null }) {
		// Dropping before a group's first tab lands before its chip, so point at the chip.
		const ag = target.anchor ? this.groupOf(target.anchor) : undefined;
		const chip = ag && ag.leafIds[0] === target.anchor?.id ? this.chipByGroup.get(ag.id) : undefined;
		const el = chip ?? target.anchor?.tabHeaderEl ?? target.lastEl;
		if (!el) return;
		const r = el.getBoundingClientRect();
		const width = 10;
		const x = (target.anchor ? r.left : r.right) - width / 2;
		const dm = this.dragManager();
		if (dm?.showOverlay) {
			dm.showOverlay((evt.target as HTMLElement).ownerDocument ?? activeDocument, { x, y: r.top, width, height: r.height });
			this.dropMarker = el;
		} else {
			// Fallback if Obsidian's internals change.
			el.addClass(target.anchor ? 'tg-drop-before' : 'tg-drop-after');
			this.dropMarker = el;
		}
	}

	private clearDropMarker() {
		if (!this.dropMarker) return;
		this.dropMarker.removeClasses(['tg-drop-before', 'tg-drop-after']);
		this.dragManager()?.hideOverlay?.();
		this.dropMarker = null;
	}

	private endGroupDrag() {
		this.clearDropMarker();
		this.draggingGroup = null;
		for (const chip of this.chipByGroup.values()) chip.removeClass('is-dragging');
	}

	/**
	 * Where would the dragged group land? Returns the tab to insert before (null = end of bar).
	 * Only the group's own tab bar is a valid target, and groups never land inside another group.
	 */
	private groupDropTarget(evt: DragEvent): { anchor: Leaf | null; lastEl: HTMLElement | null } | null {
		const g = this.draggingGroup;
		const leaves = g ? this.members(g) : [];
		const parent = leaves[0]?.parent as (TabsParent & { tabHeaderContainerEl?: HTMLElement }) | undefined;
		if (!g || !parent?.tabHeaderContainerEl?.contains(evt.target as Node)) return null;

		const ids = new Set(g.leafIds);
		// Drop slots: every visible tab, plus each collapsed group's chip (standing in for its first tab).
		const slotEl = (l: Leaf): HTMLElement | null => {
			if (!l.tabHeaderEl.hasClass('tg-hidden')) return l.tabHeaderEl;
			const lg = this.groupOf(l);
			return lg && lg.leafIds[0] === l.id ? (this.chipByGroup.get(lg.id) ?? null) : null;
		};
		const others = parent.children.filter((l) => !ids.has(l.id) && slotEl(l));
		let anchor: Leaf | null = null;
		for (const l of others) {
			const r = slotEl(l)!.getBoundingClientRect();
			if (evt.clientX < r.left + r.width / 2) {
				anchor = l;
				break;
			}
		}
		// Don't split another group: snap to its start (if we're in its first half) or past its end.
		const h = anchor ? this.groupOf(anchor) : undefined;
		if (anchor && h) {
			const hl = this.members(h);
			if (hl[0] !== anchor) {
				const after = parent.children[parent.children.indexOf(hl[hl.length - 1]) + 1];
				anchor = after ?? null;
			}
		}
		const lastLeaf = others[others.length - 1];
		const lastGroup = lastLeaf ? this.groupOf(lastLeaf) : undefined;
		const lastEl = lastLeaf ? (lastGroup?.collapsed ? this.chipByGroup.get(lastGroup.id) : lastLeaf.tabHeaderEl) ?? null : null;
		return { anchor, lastEl };
	}

	private onActiveLeafChange(leaf: Leaf | null) {
		if (!this.ready || !this.isTab(leaf)) return;
		if (leaf.id !== this.lastActive) {
			this.prevActive = this.lastActive;
			this.lastActive = leaf.id;
			// Activating a hidden tab (quick switcher, link, command...) expands its group.
			const g = this.groupOf(leaf);
			if (g?.collapsed) {
				g.collapsed = false;
				this.requestSave();
			}
		}
		this.scheduleRender();
	}

	// -------------------------------------------------------------------------
	// Rendering

	scheduleRender() {
		if (!this.ready || this.unloaded || this.frame !== null) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = null;
			this.render();
		});
	}

	render() {
		if (!this.ready || this.unloaded || this.rendering) return;
		this.rendering = true;
		try {
			const hint = this.dropHint;
			this.dropHint = null;
			if (hint && this.leaf(hint.leafId)) {
				const wasIn = this.data.groups.find((g) => g.leafIds.includes(hint.leafId));
				if (wasIn?.id !== hint.groupId) {
					for (const g of this.data.groups) g.leafIds = g.leafIds.filter((id) => id !== hint.leafId);
					const into = this.data.groups.find((g) => g.id === hint.groupId);
					if (into) into.leafIds.push(hint.leafId); // reconcile re-sorts by tab position
				}
			}
			const bars = this.collectBars();
			const opener = this.lastActive && this.known.has(this.lastActive) ? this.lastActive : this.prevActive;
			const result = reconcile({
				bars: bars.map((b) => ({ key: b.key, leafIds: b.leaves.map((l) => l.id) })),
				groups: this.data.groups,
				known: this.known,
				movedId: hint ? null : this.movedId,
				openerId: opener,
				joinNewTabs: this.data.settings.joinNewTabs,
			});
			this.movedId = null;

			for (const ev of result.evictions) {
				const leaf = this.leaf(ev.leafId);
				const after = this.leaf(ev.afterId);
				if (leaf && after) this.moveAfter(leaf, after);
			}

			const before = JSON.stringify(this.data.groups);
			this.autoSaveClosedTabs(result.members);
			this.data.groups = this.data.groups.filter((g) => result.members.has(g.id));
			for (const g of this.data.groups) g.leafIds = result.members.get(g.id)!;
			this.refreshCaches();
			if (JSON.stringify(this.data.groups) !== before) this.requestSave();

			this.known = new Set(bars.flatMap((b) => b.leaves.map((l) => l.id)));
			this.paint();
			this.switcher?.refresh();
		} finally {
			this.rendering = false;
		}
	}

	/**
	 * Grouped tabs that no longer exist were closed outside the plugin (our own "Save and close"
	 * removes the group before closing its tabs). Keep them in "Recently closed" so they can come back.
	 */
	private autoSaveClosedTabs(members: Map<string, string[]>) {
		if (!this.data.settings.autoSaveClosed) return;
		const now = Date.now();
		for (const g of this.data.groups) {
			const gone = g.leafIds.filter((id) => !this.leaf(id));
			if (gone.length === 0) continue;
			const tabs = gone
				.map((id) => g.cache?.[id])
				.filter((t): t is SavedTab => !!t && t.state.type !== 'empty');
			if (tabs.length === 0) continue;
			const wholeGroup = !members.has(g.id);
			const last = this.data.closed[0];
			if (last?.auto && last.fromGroupId === g.id && now - last.closedAt < AUTO_MERGE_MS) {
				last.tabs.push(...tabs);
				last.closedAt = now;
			} else {
				this.data.closed.unshift({
					id: randomId(),
					name: g.name,
					color: g.color,
					closedAt: now,
					tabs,
					where: g.cache?.[gone[0]] ? this.lastWhere.get(gone[0]) ?? 'main' : 'main',
					auto: true,
					fromGroupId: g.id,
				});
			}
			this.trimAuto();
			this.requestSave();
			this.notifyClosed(this.data.closed.find((c) => c.auto && c.fromGroupId === g.id)!, wholeGroup);
		}
	}

	private trimAuto() {
		const now = Date.now();
		let kept = 0;
		this.data.closed = this.data.closed.filter((c) => {
			if (!c.auto) return true;
			if (now - c.closedAt > AUTO_EXPIRE_MS) return false;
			return ++kept <= MAX_AUTO;
		});
	}

	private notifyNotice: Notice | null = null;
	private notifyClosed(cg: ClosedGroup, wholeGroup: boolean) {
		this.notifyNotice?.hide();
		const frag = createFragment((f) => {
			f.createSpan({
				text: wholeGroup
					? `Closed group “${label(cg)}” (${cg.tabs.length} tab${cg.tabs.length === 1 ? '' : 's'}). `
					: `Closed ${cg.tabs.length} tab${cg.tabs.length === 1 ? '' : 's'} from “${label(cg)}”. `,
			});
			const btn = f.createEl('button', { text: 'Restore', cls: 'mod-cta tg-notice-button' });
			btn.addEventListener('click', () => {
				this.notifyNotice?.hide();
				if (this.data.closed.includes(cg)) void this.reopenGroup(cg);
			});
		});
		this.notifyNotice = new Notice(frag, 10_000);
	}

	/** Remember where each grouped leaf lives and its current state (title + view state). */
	private lastWhere = new Map<string, Where>();
	private refreshCaches() {
		let changed = false;
		for (const g of this.data.groups) {
			const next: Record<string, SavedTab> = {};
			for (const leaf of this.members(g)) {
				const prev = g.cache?.[leaf.id];
				const tab: SavedTab = { title: leaf.getDisplayText(), state: leaf.getViewState() };
				this.lastWhere.set(leaf.id, this.whereOf(leaf));
				if (prev && prev.title === tab.title && JSON.stringify(prev.state) === JSON.stringify(tab.state)) {
					next[leaf.id] = prev;
				} else {
					next[leaf.id] = tab;
					changed = true;
				}
			}
			if (Object.keys(g.cache ?? {}).length !== Object.keys(next).length) changed = true;
			g.cache = next;
		}
		if (changed) this.requestSave();
	}

	/** Remove everything we drew (plugin unload). */
	private clearPaint() {
		for (const chip of this.chipByGroup.values()) chip.remove();
		this.chipByGroup.clear();
		for (const { btn, saved } of this.barButtons.values()) {
			btn.remove();
			saved.remove();
		}
		this.barButtons.clear();
		for (const leaf of this.painted) {
			leaf.tabHeaderEl.removeClasses(MEMBER_CLASSES);
			leaf.tabHeaderEl.style.removeProperty('--tg-color');
		}
		this.painted.clear();
	}

	/**
	 * Draw groups by updating the existing DOM in place. Elements are only added/removed when a
	 * group or tab bar actually appears/disappears: Obsidian animates anything removed from the tab
	 * bar (shrink + fade), so recreating chips on every render showed a "ghost" chip on each switch.
	 */
	private paint() {
		// --- member tab classes
		const want = new Map<Leaf, { color: string; classes: Set<string> }>();
		for (const g of this.data.groups) {
			const leaves = this.members(g);
			if (leaves.length === 0) continue;
			const parent = leaves[0].parent;
			const current = parent.children[parent.currentTab];
			leaves.forEach((leaf, i) => {
				const classes = new Set(['tg-member']);
				if (i === 0) classes.add('tg-first');
				if (i === leaves.length - 1) classes.add('tg-last');
				// Safety net: never hide the tab a bar is showing (collapse normally switches away first).
				if (g.collapsed && leaf !== current && !parent.isStacked) classes.add('tg-hidden');
				want.set(leaf, { color: COLOR_VARS[g.color], classes });
			});
		}
		for (const leaf of this.painted) {
			if (want.has(leaf)) continue;
			leaf.tabHeaderEl.removeClasses(MEMBER_CLASSES);
			leaf.tabHeaderEl.style.removeProperty('--tg-color');
		}
		for (const [leaf, w] of want) {
			const el = leaf.tabHeaderEl;
			for (const c of MEMBER_CLASSES) {
				if (el.hasClass(c) !== w.classes.has(c)) el.toggleClass(c, w.classes.has(c));
			}
			if (el.style.getPropertyValue('--tg-color') !== w.color) el.style.setProperty('--tg-color', w.color);
		}
		this.painted = new Set(want.keys());

		// --- chips (persistent per group)
		const seen = new Set<string>();
		for (const g of this.data.groups) {
			const leaves = this.members(g);
			if (leaves.length === 0 || leaves[0].parent.isStacked) continue;
			let chip = this.chipByGroup.get(g.id);
			if (!chip) {
				chip = this.makeChip(g.id);
				this.chipByGroup.set(g.id, chip);
			}
			this.updateChip(chip, g, leaves);
			const first = leaves[0].tabHeaderEl;
			if (chip.nextElementSibling !== first) first.insertAdjacentElement('beforebegin', chip);
			seen.add(g.id);
		}
		for (const [id, chip] of this.chipByGroup) {
			if (seen.has(id)) continue;
			chip.remove();
			this.chipByGroup.delete(id);
		}

		// --- "tab groups" + "saved groups" buttons in each main-area tab bar, after the + button
		const liveBars = new Set<TabsParent>();
		for (const bar of this.collectBars()) {
			if (bar.leaves[0] && this.whereOf(bar.leaves[0]) !== 'main') continue; // sidebars: chips only
			const container = (bar.parent as TabsParent & { tabHeaderContainerEl?: HTMLElement }).tabHeaderContainerEl;
			const newTab = container?.querySelector(':scope > .workspace-tab-header-new-tab');
			if (!container || !newTab) continue;
			liveBars.add(bar.parent);
			let buttons = this.barButtons.get(bar.parent);
			if (!buttons) {
				buttons = this.makeBarButtons(bar.parent);
				this.barButtons.set(bar.parent, buttons);
			}
			if (newTab.nextElementSibling !== buttons.btn) newTab.insertAdjacentElement('afterend', buttons.btn);
			if (buttons.btn.nextElementSibling !== buttons.saved) buttons.btn.insertAdjacentElement('afterend', buttons.saved);
			const n = String(this.data.closed.filter((c) => !c.auto).length || '');
			const badge = buttons.saved.querySelector<HTMLElement>('.tg-badge');
			if ((badge?.textContent ?? '') !== n) {
				badge?.remove();
				if (n) buttons.saved.createSpan({ cls: 'tg-badge', text: n });
			}
		}
		for (const [parent, { btn, saved }] of this.barButtons) {
			if (liveBars.has(parent)) continue;
			btn.remove();
			saved.remove();
			this.barButtons.delete(parent);
		}
	}

	private makeBarButtons(parent: TabsParent): { btn: HTMLElement; saved: HTMLElement } {
		const btn = createDiv({ cls: 'tg-bar-button clickable-icon', attr: { 'aria-label': 'Tab groups' } });
		setIcon(btn, 'group');
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			const leaf = parent.children[parent.currentTab] ?? parent.children[0];
			if (!leaf) return;
			const r = btn.getBoundingClientRect();
			this.barMenu(leaf).showAtPosition({ x: r.left, y: r.bottom + 4 }, btn.doc);
		});
		btn.addEventListener('dblclick', (e) => e.stopPropagation());

		const saved = createDiv({ cls: 'tg-bar-button tg-saved-button clickable-icon', attr: { 'aria-label': 'Saved tab groups' } });
		setIcon(saved, 'archive');
		saved.addEventListener('click', (e) => {
			e.stopPropagation();
			const r = saved.getBoundingClientRect();
			this.savedMenu().showAtPosition({ x: r.left, y: r.bottom + 4 }, saved.doc);
		});
		saved.addEventListener('dblclick', (e) => e.stopPropagation());
		return { btn, saved };
	}

	/** Bring a chip's look up to date, touching the DOM only when something changed. */
	private updateChip(chip: HTMLElement, g: TabGroup, leaves: Leaf[]) {
		const count = leaves.length;
		const color = COLOR_VARS[g.color];
		if (chip.style.getPropertyValue('--tg-color') !== color) chip.style.setProperty('--tg-color', color);
		if (chip.dataset.color !== g.color) chip.dataset.color = g.color;
		if (chip.hasClass('is-collapsed') !== g.collapsed) chip.toggleClass('is-collapsed', g.collapsed);
		if (chip.hasClass('is-unnamed') !== !g.name) chip.toggleClass('is-unnamed', !g.name);

		const sig = `${g.name}\u0000${g.collapsed ? count : ''}`;
		if (chip.dataset.sig !== sig) {
			chip.dataset.sig = sig;
			chip.empty();
			if (g.name) chip.createSpan({ cls: 'tg-chip-name', text: g.name });
			if (g.collapsed) chip.createSpan({ cls: 'tg-chip-count', text: String(count) });
		}
		const tip = [
			`${label(g)} – ${count} tab${count === 1 ? '' : 's'}`,
			...leaves.slice(0, 12).map((l) => `• ${l.getDisplayText()}`),
			...(count > 12 ? [`• …and ${count - 12} more`] : []),
			'',
			`Click to ${g.collapsed ? 'expand' : 'collapse'} · middle-click to save & close · drag to move · right-click for options`,
		].join('\n');
		if (chip.getAttr('aria-label') !== tip) chip.setAttr('aria-label', tip);
	}

	/** Create a chip for group `id`. Handlers look the group up at event time, so the chip can live long. */
	private makeChip(id: string): HTMLElement {
		const chip = createDiv({ cls: 'tg-chip' });
		const group = () => this.data.groups.find((x) => x.id === id);
		chip.setAttr('data-tooltip-position', 'bottom');
		chip.setAttr('draggable', 'true');

		chip.addEventListener('mousedown', (e) => e.stopPropagation());
		// Swallow double-clicks so Obsidian doesn't open a new tab from the tab bar.
		chip.addEventListener('dblclick', (e) => {
			e.stopPropagation();
			e.preventDefault();
		});
		chip.addEventListener('click', (e) => {
			e.stopPropagation();
			const g = group();
			if (g) this.toggleCollapsed(g);
		});
		chip.addEventListener('auxclick', (e) => {
			if (e.button !== 1) return;
			e.preventDefault();
			e.stopPropagation();
			const g = group();
			if (g) this.closeGroup(g, true);
		});
		// Right-click, or long-press on touch screens.
		onLongPress(chip, (pos) => {
			const g = group();
			if (g) this.groupMenu(g).showAtPosition(pos, chip.doc);
		});

		// Drag the chip to move the whole group.
		chip.addEventListener('dragstart', (e) => {
			e.stopPropagation();
			const g = group();
			if (!g) return;
			this.draggingGroup = g;
			chip.addClass('is-dragging');
			e.dataTransfer?.setData('text/plain', label(g));
			if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
		});

		// Drop a tab onto the chip to add it to the group.
		const tabOver = () => {
			const leaf = this.draggingLeaf;
			const g = group();
			if (!leaf || !g || this.draggingGroup) return false;
			const first = this.members(g)[0];
			return !!first && first.parent === leaf.parent;
		};
		chip.addEventListener('dragover', (e) => {
			if (!tabOver()) return;
			e.preventDefault(); // also stops Obsidian's own tab-drop handling here
			if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
			this.dragManager()?.hideOverlay?.(); // the chip highlight is the indicator here
			chip.addClass('is-drop-target');
		});
		chip.addEventListener('dragleave', () => chip.removeClass('is-drop-target'));
		chip.addEventListener('drop', (e) => {
			chip.removeClass('is-drop-target');
			const leaf = this.draggingLeaf;
			const g = group();
			if (!leaf || !g || !tabOver()) return;
			e.preventDefault();
			e.stopPropagation();
			this.draggingLeaf = null;
			if (!g.leafIds.includes(leaf.id)) this.addToGroup(leaf, g);
		});
		return chip;
	}

	// -------------------------------------------------------------------------
	// Group operations

	private nextColor(): GroupColor {
		const used = new Map<GroupColor, number>(COLORS.map((c) => [c, 0]));
		for (const g of this.data.groups) used.set(g.color, (used.get(g.color) ?? 0) + 1);
		const palette = COLORS.filter((c) => c !== 'grey');
		return palette.reduce((best, c) => (used.get(c)! < used.get(best)! ? c : best), palette[0]);
	}

	private detachFromGroups(leaf: Leaf) {
		for (const g of this.data.groups) g.leafIds = g.leafIds.filter((id) => id !== leaf.id);
		this.data.groups = this.data.groups.filter((g) => g.leafIds.length > 0);
	}

	createGroup(leaf: Leaf, opts: { name?: string; edit?: boolean } = {}): TabGroup {
		this.detachFromGroups(leaf);
		const g: TabGroup = { id: randomId(), name: opts.name ?? '', color: this.nextColor(), collapsed: false, leafIds: [leaf.id] };
		this.data.groups.push(g);
		this.commit();
		if (opts.edit ?? this.data.settings.editOnCreate) new EditGroupModal(this, g).open();
		return g;
	}

	/** Folder a tab's file lives in ('' for vault root, null when the tab has no file). Works for not-yet-loaded tabs. */
	folderOf(leaf: Leaf): string | null {
		const file = (leaf.getViewState().state as { file?: unknown } | undefined)?.file;
		if (typeof file !== 'string') return null;
		const i = file.lastIndexOf('/');
		return i === -1 ? '' : file.slice(0, i);
	}

	/** Group every ungrouped tab in this bar by folder (folders with 2+ open tabs). */
	groupByFolder(anchor: Leaf) {
		const parent = anchor.parent;
		const byFolder = new Map<string, Leaf[]>();
		for (const leaf of [...parent.children]) {
			if (this.groupOf(leaf)) continue;
			const folder = this.folderOf(leaf);
			if (folder === null) continue;
			byFolder.set(folder, [...(byFolder.get(folder) ?? []), leaf]);
		}
		let made = 0;
		for (const [folder, leaves] of byFolder) {
			if (leaves.length < 2) continue;
			const name = folder === '' ? this.app.vault.getName() : folder.split('/').pop()!;
			const g = this.createGroup(leaves[0], { name, edit: false });
			for (const leaf of leaves.slice(1)) this.addToGroup(leaf, g);
			made++;
		}
		new Notice(made ? `Made ${made} group${made === 1 ? '' : 's'} by folder.` : 'No folder has 2 or more ungrouped tabs open.');
	}

	collapseOthers(keep: TabGroup) {
		const parent = this.members(keep)[0]?.parent;
		keep.collapsed = false;
		for (const g of this.data.groups) {
			if (g !== keep && this.members(g)[0]?.parent === parent && !g.collapsed) this.toggleCollapsed(g, true);
		}
		this.commit();
	}

	addToGroup(leaf: Leaf, g: TabGroup) {
		const leaves = this.members(g);
		const last = leaves[leaves.length - 1];
		if (!last || last.parent !== leaf.parent) {
			new Notice('Tabs can only join a group in the same tab bar.');
			return;
		}
		this.detachFromGroups(leaf);
		if (!g.leafIds.includes(last.id)) return; // group vanished
		this.moveAfter(leaf, last);
		g.leafIds.push(leaf.id);
		g.collapsed = false;
		this.commit();
	}

	removeFromGroup(leaf: Leaf) {
		const g = this.groupOf(leaf);
		if (!g) return;
		const leaves = this.members(g);
		// Move it out of the middle so the group stays contiguous.
		if (leaves.length > 1 && leaves[leaves.length - 1] !== leaf && leaves[0] !== leaf) {
			this.moveAfter(leaf, leaves[leaves.length - 1]);
		}
		this.detachFromGroups(leaf);
		this.commit();
	}

	toggleCollapsed(g: TabGroup, collapsed = !g.collapsed) {
		g.collapsed = collapsed;
		// On phones there is no tab bar: collapsing only folds the group in the tab switcher.
		if (collapsed && !this.isPhone()) {
			const leaves = this.members(g);
			const parent = leaves[0]?.parent;
			const current = parent?.children[parent.currentTab];
			if (parent && current && g.leafIds.includes(current.id)) {
				// Like a browser: step to the nearest visible tab outside the group,
				// or open a new tab if there is none.
				const ids = new Set(g.leafIds);
				const usable = (l: Leaf) => !ids.has(l.id) && !this.groupOf(l)?.collapsed;
				const first = parent.children.indexOf(leaves[0]);
				const last = parent.children.indexOf(leaves[leaves.length - 1]);
				let target =
					parent.children.slice(last + 1).find(usable) ?? parent.children.slice(0, first).reverse().find(usable);
				if (!target) {
					target = this.app.workspace.createLeafInParent(parent, last + 1) as Leaf;
					this.known.add(target.id);
				}
				const focused = this.currentLeaf() === current;
				if (focused || !this.currentLeaf()) this.app.workspace.setActiveLeaf(target, { focus: true });
				else parent.selectTab(target);
			}
		}
		this.commit();
	}

	ungroup(g: TabGroup) {
		this.data.groups = this.data.groups.filter((x) => x !== g);
		this.commit();
	}

	/** Close every tab in the group. When `save` is true the group can be reopened later. */
	closeGroup(g: TabGroup, save = true) {
		const leaves = this.members(g);
		if (save) {
			const tabs: SavedTab[] = leaves
				.map((l) => ({ title: l.getDisplayText(), state: l.getViewState(), eState: l.getEphemeralState() as unknown }))
				.filter((t) => t.state.type !== 'empty');
			if (tabs.length > 0) {
				this.data.closed = this.data.closed.filter((c) => c.id !== g.id);
				const where = leaves[0] ? this.whereOf(leaves[0]) : 'main';
				this.data.closed.unshift({ id: g.id, name: g.name, color: g.color, closedAt: Date.now(), tabs, where });
				let manual = 0;
				this.data.closed = this.data.closed.filter((c) => c.auto || ++manual <= this.data.settings.maxClosed);
			}
		}
		this.data.groups = this.data.groups.filter((x) => x !== g);
		this.commit();
		for (const leaf of leaves) leaf.detach();
		if (save) {
			const where = this.isPhone() ? 'the tab groups button in the tab switcher' : 'the saved-groups button in the tab bar';
			new Notice(`Saved “${label(g)}” (${leaves.length} tab${leaves.length === 1 ? '' : 's'}). Bring it back from ${where}.`);
		}
	}

	/** Tab bar a saved group should come back into. */
	private restoreParent(where: Where = 'main'): TabsParent | null {
		const ws = this.app.workspace;
		if (where !== 'main') {
			const split = where === 'left' ? ws.leftSplit : ws.rightSplit;
			let found: Leaf | null = null;
			ws.iterateAllLeaves((l) => {
				if (!found && l.getRoot() === split && this.isTab(l)) found = l;
			});
			if (found) return (found as Leaf).parent;
		}
		const main = this.activeMainLeaf() ?? (ws.getLeaf('tab') as Leaf);
		return this.isTab(main) ? main.parent : null;
	}

	async reopenGroup(cg: ClosedGroup) {
		const existing = cg.fromGroupId ? this.data.groups.find((g) => g.id === cg.fromGroupId) : undefined;
		const existingLeaves = existing ? this.members(existing) : [];
		if (existing && existingLeaves.length) {
			const lastLeaf = existingLeaves[existingLeaves.length - 1];
			const parent = lastLeaf.parent;
			let index = parent.children.indexOf(lastLeaf) + 1;
			const added: Leaf[] = [];
			for (const tab of cg.tabs) {
				const leaf = this.app.workspace.createLeafInParent(parent, index++) as Leaf;
				this.known.add(leaf.id);
				await leaf.setViewState({ ...tab.state, active: false }, tab.eState);
				added.push(leaf);
			}
			existing.leafIds.push(...added.map((l) => l.id));
			existing.collapsed = false;
			this.data.closed = this.data.closed.filter((c) => c !== cg);
			if (added[0]) this.app.workspace.setActiveLeaf(added[0], { focus: true });
			this.commit();
			return;
		}
		this.data.closed = this.data.closed.filter((c) => c !== cg);
		const id = [cg.fromGroupId, cg.id].find((x) => x && !this.data.groups.some((g) => g.id === x)) ?? randomId();
		await this.openTabsAsGroup(cg.tabs, { id, name: cg.name, color: cg.color, where: cg.where });
	}

	/** Open `tabs` as a new group (at the end of the tab bar `where` points to). */
	private async openTabsAsGroup(
		tabs: SavedTab[],
		meta: { id?: string; name: string; color: GroupColor; where?: Where; origin?: string },
	): Promise<TabGroup | null> {
		const parent = this.restoreParent(meta.where);
		if (!parent) return null;
		// A lone "New tab" gets replaced, like a browser.
		const loneEmpty =
			parent.children.length === 1 && parent.children[0].view.getViewType() === 'empty' ? parent.children[0] : null;

		const leaves: Leaf[] = [];
		for (const tab of tabs) {
			// createLeafInParent is typed for splits but works for tab containers too.
			const leaf = this.app.workspace.createLeafInParent(parent as never, parent.children.length) as Leaf;
			this.known.add(leaf.id);
			await leaf.setViewState({ ...tab.state, active: false }, tab.eState);
			leaves.push(leaf);
		}
		const g: TabGroup = {
			id: meta.id ?? randomId(),
			name: meta.name,
			color: meta.color,
			collapsed: false,
			leafIds: leaves.map((l) => l.id),
			...(meta.origin ? { origin: meta.origin } : {}),
		};
		this.data.groups.push(g);
		if (leaves[0]) {
			if (meta.where === 'left' || meta.where === 'right') void this.app.workspace.revealLeaf(leaves[0]);
			else this.app.workspace.setActiveLeaf(leaves[0], { focus: true });
		}
		loneEmpty?.detach();
		this.commit();
		return g;
	}

	/** Is local group `x` the same group as remote group `g` (one was opened from the other)? */
	private sameGroup(x: TabGroup, g: TabGroup): boolean {
		return x.id === g.id || x.origin === g.id || (!!g.origin && (g.origin === x.id || g.origin === x.origin));
	}

	/** Tabs of a group open on another device, from its auto-saved cache. */
	remoteTabs(g: TabGroup): SavedTab[] {
		return g.leafIds.map((id) => g.cache?.[id]).filter((t): t is SavedTab => !!t && t.state.type !== 'empty');
	}

	/** Open a group from another device here (or show it, if it's already open here). */
	async openRemoteGroup(g: TabGroup) {
		const here = this.data.groups.find((x) => this.sameGroup(x, g) && this.members(x).length);
		const hereLeaves = here ? this.members(here) : [];
		if (here && hereLeaves[0]) {
			here.collapsed = false;
			this.app.workspace.setActiveLeaf(hereLeaves[0], { focus: true });
			this.commit();
			return;
		}
		const tabs = this.remoteTabs(g);
		if (!tabs.length) return;
		await this.openTabsAsGroup(tabs, { name: g.name, color: g.color, where: 'main', origin: g.id });
	}

	/** Move a whole group one slot left (-1) or right (+1), stepping over neighbouring groups. */
	moveGroup(g: TabGroup, dir: -1 | 1) {
		const leaves = this.members(g);
		const parent = leaves[0]?.parent;
		if (!parent) return;
		const first = parent.children.indexOf(leaves[0]);
		const last = parent.children.indexOf(leaves[leaves.length - 1]);
		if (dir < 0) {
			const prev = parent.children[first - 1];
			if (!prev) return;
			const pg = this.groupOf(prev);
			this.moveBlockBefore(leaves, pg ? this.members(pg)[0] : prev);
		} else {
			const next = parent.children[last + 1];
			if (!next) return;
			const ng = this.groupOf(next);
			const ngMembers = ng ? this.members(ng) : [];
			const after = ngMembers[ngMembers.length - 1] ?? next;
			this.moveBlockBefore(leaves, parent.children[parent.children.indexOf(after) + 1] ?? null);
		}
		this.commit();
	}

	private canMoveGroup(g: TabGroup, dir: -1 | 1): boolean {
		const leaves = this.members(g);
		const parent = leaves[0]?.parent;
		if (!parent) return false;
		const i = dir < 0 ? parent.children.indexOf(leaves[0]) - 1 : parent.children.indexOf(leaves[leaves.length - 1]) + 1;
		return !!parent.children[i];
	}

	/** Open one tab out of a saved group (it leaves the saved group). */
	async openSavedTab(cg: ClosedGroup, tab: SavedTab, consume = true) {
		const parent = this.restoreParent(cg.where);
		if (!parent) return;
		const current = parent.children[parent.currentTab];
		const index = current ? parent.children.indexOf(current) + 1 : parent.children.length;
		const leaf = this.app.workspace.createLeafInParent(parent as never, index) as Leaf;
		this.known.add(leaf.id);
		await leaf.setViewState({ ...tab.state, active: false }, tab.eState);
		if (consume) {
			cg.tabs = cg.tabs.filter((t) => t !== tab);
			if (cg.tabs.length === 0) this.data.closed = this.data.closed.filter((c) => c !== cg);
		}
		if (cg.where === 'left' || cg.where === 'right') void this.app.workspace.revealLeaf(leaf);
		else this.app.workspace.setActiveLeaf(leaf, { focus: true });
		this.commit();
	}

	deleteSaved(cg: ClosedGroup) {
		this.data.closed = this.data.closed.filter((c) => c !== cg);
		this.commit();
	}

	/** Brave-style saved groups dropdown. */
	private ago(ts: number): string {
		const m = Math.round((Date.now() - ts) / 60_000);
		if (m < 1) return 'just now';
		if (m < 60) return `${m} min ago`;
		const h = Math.round(m / 60);
		if (h < 24) return `${h} h ago`;
		return `${Math.round(h / 24)} d ago`;
	}

	/** Brave-style dropdown: groups you saved, plus tabs that were closed by accident (auto-saved). */
	savedMenu(): Menu {
		const menu = new Menu();
		const saved = this.data.closed.filter((c) => !c.auto);
		const recent = this.data.closed.filter((c) => c.auto);
		const remote = this.remoteDevices();
		if (saved.length === 0 && recent.length === 0 && remote.length === 0) {
			menu.addItem((i) =>
				i
					.setTitle(
						Platform.isMobile
							? 'Nothing saved yet. Long-press a group → Save and close group.'
							: 'Nothing saved yet. Right-click a group’s chip → Save and close group.',
					)
					.setIsLabel(true),
			);
			return menu;
		}
		const addEntry = (cg: ClosedGroup) =>
			menu.addItem((item) => {
				const where = cg.where === 'left' ? ' · left sidebar' : cg.where === 'right' ? ' · right sidebar' : '';
				const when = cg.auto ? ` · ${this.ago(cg.closedAt)}` : '';
				item.setTitle(`${label(cg)} (${cg.tabs.length})${where}${when}`).setIcon(cg.auto ? 'history' : 'folder-closed');
				this.colorIcon(item, cg.color);
				const fn = (item as unknown as { setSubmenu?: () => Menu }).setSubmenu;
				const sub = typeof fn === 'function' ? fn.call(item) : null;
				if (!sub) {
					item.onClick(() => void this.reopenGroup(cg));
					return;
				}
				const back = cg.fromGroupId && this.data.groups.some((g) => g.id === cg.fromGroupId);
				sub.addItem((i) =>
					i
						.setTitle(back ? `Restore into “${label(cg)}”` : cg.tabs.length > 1 ? 'Restore all as a group' : 'Restore')
						.setIcon('archive-restore')
						.onClick(() => void this.reopenGroup(cg)),
				);
				sub.addSeparator();
				sub.addItem((i) => i.setTitle('Open one tab:').setIsLabel(true));
				for (const tab of cg.tabs) {
					sub.addItem((i) => i.setTitle(tab.title || tab.state.type).setIcon('file').onClick(() => void this.openSavedTab(cg, tab)));
				}
				sub.addSeparator();
				sub.addItem((i) => i.setTitle(cg.auto ? 'Forget' : 'Delete saved group').setIcon('trash').setWarning(true).onClick(() => this.deleteSaved(cg)));
			});

		if (saved.length) {
			menu.addItem((i) => i.setTitle('Saved groups').setIsLabel(true));
			saved.forEach(addEntry);
		}
		if (recent.length) {
			if (saved.length) menu.addSeparator();
			menu.addItem((i) => i.setTitle('Recently closed (auto-saved)').setIsLabel(true));
			recent.forEach(addEntry);
			menu.addItem((i) =>
				i.setTitle('Clear recently closed').setIcon('x').onClick(() => {
					this.data.closed = this.data.closed.filter((c) => !c.auto);
					this.commit();
				}),
			);
		}
		this.addRemoteSection(menu, saved.length + recent.length > 0);
		return menu;
	}

	/** Other devices that have groups open, newest first. */
	remoteDevices(): [string, Device][] {
		return Object.entries(this.others)
			.filter(([, d]) => d.groups.some((g) => this.remoteTabs(g).length))
			.sort(([, a], [, b]) => b.updatedAt - a.updatedAt);
	}

	/** "Open on other devices": groups another device has open, which can be opened here too. */
	private addRemoteSection(menu: Menu, separator: boolean) {
		const devices = this.remoteDevices();
		if (!devices.length) return;
		if (separator) menu.addSeparator();
		for (const [, d] of devices) {
			menu.addItem((i) => i.setTitle(`Open on ${d.name} · ${this.ago(d.updatedAt)}`).setIsLabel(true));
			for (const g of d.groups) {
				const tabs = this.remoteTabs(g);
				if (!tabs.length) continue;
				const here = this.data.groups.find((x) => this.sameGroup(x, g) && this.members(x).length);
				menu.addItem((item) => {
					item.setTitle(`${label(g)} (${tabs.length})${here ? ' · open here' : ''}`).setIcon(d.kind === 'desktop' ? 'monitor' : d.kind === 'tablet' ? 'tablet' : 'smartphone');
					this.colorIcon(item, g.color);
					const fn = (item as unknown as { setSubmenu?: () => Menu }).setSubmenu;
					const sub = typeof fn === 'function' ? fn.call(item) : null;
					if (!sub) {
						item.onClick(() => void this.openRemoteGroup(g));
						return;
					}
					sub.addItem((i) =>
						i
							.setTitle(here ? 'Show here' : 'Open here as a group')
							.setIcon(here ? 'eye' : 'download')
							.onClick(() => void this.openRemoteGroup(g)),
					);
					sub.addSeparator();
					sub.addItem((i) => i.setTitle('Open one tab:').setIsLabel(true));
					for (const tab of tabs) {
						sub.addItem((i) =>
							i
								.setTitle(tab.title || tab.state.type)
								.setIcon('file')
								.onClick(() => void this.openSavedTab({ id: '', name: g.name, color: g.color, closedAt: 0, tabs: [tab] }, tab, false)),
						);
					}
				});
			}
		}
	}

	/** Bring back the most recent auto-saved (accidentally closed) tabs. */
	restoreLastClosed() {
		const cg = this.data.closed.find((c) => c.auto) ?? this.data.closed[0];
		if (!cg) new Notice('Nothing to restore.');
		else void this.reopenGroup(cg);
	}

	newTabInGroup(g: TabGroup) {
		const leaves = this.members(g);
		const last = leaves[leaves.length - 1];
		if (!last) return;
		const parent = last.parent;
		const leaf = this.app.workspace.createLeafInParent(parent, parent.children.indexOf(last) + 1) as Leaf;
		g.leafIds.push(leaf.id);
		g.collapsed = false;
		this.known.add(leaf.id);
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
		this.commit();
	}

	/** Persist and redraw after a user-driven change. */
	commit() {
		this.requestSave();
		this.render();
	}

	// -------------------------------------------------------------------------
	// Menus

	private groupsInBar(leaf: Leaf): TabGroup[] {
		return this.data.groups.filter((g) => this.members(g)[0]?.parent === leaf.parent);
	}

	private colorIcon(item: MenuItem, color: GroupColor) {
		(item as unknown as { iconEl?: HTMLElement }).iconEl?.style.setProperty('color', COLOR_VARS[color]);
	}

	/** Tab right-click menu. Uses the "title" section so it sits at the very top. */
	/**
	 * Tab right-click menu. Everything group-related sits under one highlighted
	 * "Tab group" entry at the top (a submenu), so the rest of the menu stays as it was.
	 * `flat` puts the items directly in `menu` instead (used by the tab-bar button).
	 */
	private addLeafMenuItems(menu: Menu, leaf: Leaf, flat = false) {
		if (!this.isTab(leaf)) return;
		const current = this.groupOf(leaf);

		let target: Menu = menu;
		if (!flat) {
			let sub: Menu | null = null;
			menu.addItem((item) => {
				item.setSection('title')
					.setTitle(current ? `Tab group: ${label(current)}` : 'Add to tab group')
					.setIcon('group');
				const dom = (item as unknown as { dom?: HTMLElement }).dom;
				dom?.addClass('tg-menu-entry');
				dom?.style.setProperty('--tg-color', current ? COLOR_VARS[current.color] : 'var(--interactive-accent)');
				const fn = (item as unknown as { setSubmenu?: () => Menu }).setSubmenu;
				sub = typeof fn === 'function' ? fn.call(item) : null;
			});
			if (sub) target = sub;
		}
		this.fillLeafGroupItems(target, leaf, target === menu ? 'title' : undefined);
	}

	private fillLeafGroupItems(menu: Menu, leaf: Leaf, section?: string) {
		const current = this.groupOf(leaf);
		const others = this.groupsInBar(leaf).filter((g) => g !== current);
		const add = (cb: (item: MenuItem) => void) =>
			menu.addItem((item) => {
				if (section) item.setSection(section);
				cb(item);
			});

		add((item) =>
			item
				.setTitle(current ? 'Move to new group' : 'New group')
				.setIcon('plus-circle')
				.onClick(() => this.createGroup(leaf)),
		);
		for (const g of others) {
			add((item) => {
				item.setTitle(`${current ? 'Move' : 'Add'} to “${label(g)}”`)
					.setIcon('circle')
					.onClick(() => this.addToGroup(leaf, g));
				this.colorIcon(item, g.color);
			});
		}
		if (current) {
			add((item) =>
				item
					.setTitle(`Remove from “${label(current)}”`)
					.setIcon('ungroup')
					.onClick(() => this.removeFromGroup(leaf)),
			);
			if (!section) {
				menu.addSeparator();
				menu.addItem((i) =>
					i
						.setTitle(current.collapsed ? 'Expand group' : 'Collapse group')
						.setIcon(current.collapsed ? 'chevrons-up-down' : 'chevrons-down-up')
						.onClick(() => this.toggleCollapsed(current)),
				);
				menu.addItem((i) => i.setTitle('Name & color…').setIcon('pencil').onClick(() => new EditGroupModal(this, current).open()));
				menu.addItem((i) => i.setTitle('Save and close group').setIcon('archive').onClick(() => this.closeGroup(current, true)));
			}
		}
	}

	/** Menu for the tab-groups button in a tab bar. `leaf` is the tab currently shown there. */
	private barMenu(leaf: Leaf): Menu {
		const menu = new Menu();
		const title = leaf.getDisplayText() || 'this tab';
		const current = this.groupOf(leaf);
		menu.addItem((i) => i.setSection('title').setTitle(`Current tab: ${title}`).setIsLabel(true));
		this.addLeafMenuItems(menu, leaf, true);
		menu.addItem((i) => i.setSection('title').setTitle('Group all tabs by folder').setIcon('folder-tree').onClick(() => this.groupByFolder(leaf)));

		const inBar = this.data.groups.filter((g) => this.members(g)[0]?.parent === leaf.parent);
		if (inBar.length) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Groups in this bar').setIsLabel(true));
			for (const g of inBar) {
				menu.addItem((i) => {
					i.setTitle(`${g.collapsed ? 'Expand' : 'Collapse'} “${label(g)}” (${g.leafIds.length})`)
						.setIcon(g.collapsed ? 'chevron-right' : 'chevron-down')
						.onClick(() => this.toggleCollapsed(g));
					this.colorIcon(i, g.color);
				});
			}
			if (inBar.length > 1) {
				menu.addItem((i) =>
					i.setTitle('Collapse all').setIcon('chevrons-down-up').onClick(() => {
						for (const g of inBar) this.toggleCollapsed(g, true);
					}),
				);
				menu.addItem((i) =>
					i.setTitle('Expand all').setIcon('chevrons-up-down').onClick(() => {
						for (const g of inBar) g.collapsed = false;
						this.commit();
					}),
				);
			}
		}
		if (current) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle(`Name & color of “${label(current)}”…`).setIcon('pencil').onClick(() => new EditGroupModal(this, current).open()));
			menu.addItem((i) => i.setTitle(`Save and close “${label(current)}”`).setIcon('archive').onClick(() => this.closeGroup(current, true)));
		}
		const remoteCount = this.remoteDevices().length;
		if (this.isPhone() || remoteCount) {
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle(remoteCount ? 'Saved, recently closed & other devices…' : 'Saved & recently closed…')
					.setIcon('archive')
					.onClick(() => window.setTimeout(() => this.savedMenu().showAtPosition({ x: 0, y: window.innerHeight }), 50)),
			);
		}
		if (this.data.closed.length && !this.isPhone()) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Saved groups').setIsLabel(true));
			for (const cg of this.data.closed.slice(0, 10)) {
				menu.addItem((i) => {
					i.setTitle(`${label(cg)} (${cg.tabs.length})`).setIcon('archive-restore').onClick(() => void this.reopenGroup(cg));
					this.colorIcon(i, cg.color);
				});
			}
			if (this.data.closed.length > 10) {
				menu.addItem((i) =>
					i.setTitle('More…').onClick(() => new ClosedGroupPicker(this.app, this.data.closed, (cg) => void this.reopenGroup(cg)).open()),
				);
			}
		}
		return menu;
	}

	groupMenu(g: TabGroup): Menu {
		const menu = new Menu();
		menu.addItem((i) => i.setTitle('Name & color…').setIcon('pencil').onClick(() => new EditGroupModal(this, g).open()));
		menu.addItem((i) =>
			i
				.setTitle(g.collapsed ? 'Expand group' : 'Collapse group')
				.setIcon(g.collapsed ? 'chevrons-up-down' : 'chevrons-down-up')
				.onClick(() => this.toggleCollapsed(g)),
		);
		menu.addItem((i) => i.setTitle('Collapse other groups').setIcon('focus').onClick(() => this.collapseOthers(g)));
		menu.addItem((i) => i.setTitle('New tab in group').setIcon('plus').onClick(() => this.newTabInGroup(g)));
		// Touch screens can't drag groups, so offer moving them here too.
		const [left, right] = this.isPhone() ? ['Move group up', 'Move group down'] : ['Move group left', 'Move group right'];
		if (this.canMoveGroup(g, -1)) menu.addItem((i) => i.setTitle(left).setIcon(this.isPhone() ? 'arrow-up' : 'arrow-left').onClick(() => this.moveGroup(g, -1)));
		if (this.canMoveGroup(g, 1)) menu.addItem((i) => i.setTitle(right).setIcon(this.isPhone() ? 'arrow-down' : 'arrow-right').onClick(() => this.moveGroup(g, 1)));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle('Ungroup').setIcon('ungroup').onClick(() => this.ungroup(g)));
		menu.addItem((i) => i.setTitle('Save and close group').setIcon('archive').onClick(() => this.closeGroup(g, true)));
		menu.addItem((i) =>
			i
				.setTitle('Delete group and close tabs')
				.setIcon('trash')
				.setWarning(true)
				.onClick(() => this.closeGroup(g, false)),
		);
		return menu;
	}

	private showGroupsMenu(evt: MouseEvent) {
		const menu = new Menu();
		if (this.data.groups.length === 0 && this.data.closed.length === 0 && this.remoteDevices().length === 0) {
			menu.addItem((i) =>
				i.setTitle(`No tab groups yet. ${Platform.isMobile ? 'Long-press a tab' : 'Right-click a tab'} to make one.`).setDisabled(true),
			);
		}
		if (this.data.groups.length > 0) {
			menu.addItem((i) => i.setTitle('Open groups').setIsLabel(true));
			for (const g of this.data.groups) {
				menu.addItem((i) => {
					i.setTitle(`${label(g)} (${g.leafIds.length})`)
						.setIcon(g.collapsed ? 'chevron-right' : 'chevron-down')
						.onClick(() => this.toggleCollapsed(g));
					(i as unknown as { iconEl?: HTMLElement }).iconEl?.style.setProperty('color', COLOR_VARS[g.color]);
				});
			}
		}
		if (this.data.closed.length > 0) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle('Saved groups – click to restore').setIsLabel(true));
			for (const cg of this.data.closed) {
				menu.addItem((i) => {
					i.setTitle(`${label(cg)} (${cg.tabs.length})`)
						.setIcon('archive-restore')
						.onClick(() => void this.reopenGroup(cg));
					(i as unknown as { iconEl?: HTMLElement }).iconEl?.style.setProperty('color', COLOR_VARS[cg.color]);
				});
			}
		}
		this.addRemoteSection(menu, this.data.groups.length + this.data.closed.length > 0);
		menu.showAtMouseEvent(evt);
	}

	/** What the phone tab switcher needs from us. */
	private switcherHost() {
		const byId = (id: string) => this.data.groups.find((g) => g.id === id);
		return {
			groups: () =>
				this.data.groups.map((g) => ({
					id: g.id,
					name: g.name,
					color: COLOR_VARS[g.color],
					colorName: g.color,
					collapsed: g.collapsed,
					leafIds: g.leafIds,
				})),
			titleOf: (id: string) => this.leaf(id)?.getDisplayText() ?? '',
			activeLeafId: () => this.activeMainLeaf()?.id ?? null,
			noteMoved: (id: string) => {
				this.movedId = id;
			},
			toggle: (id: string) => {
				const g = byId(id);
				if (g) this.toggleCollapsed(g);
			},
			groupMenu: (id: string) => {
				const g = byId(id);
				return g ? this.groupMenu(g) : null;
			},
			saveAndClose: (id: string) => {
				const g = byId(id);
				if (g) this.closeGroup(g, true);
			},
			switcherMenu: () => {
				const leaf = this.activeMainLeaf();
				return leaf && this.isTab(leaf) ? this.barMenu(leaf) : this.savedMenu();
			},
		};
	}

	// -------------------------------------------------------------------------
	// Commands

	private registerCommands() {
		const withLeaf = (fn: (leaf: Leaf) => void) => (checking: boolean) => {
			const leaf = this.currentLeaf();
			if (!leaf) return false;
			if (!checking) fn(leaf);
			return true;
		};
		const withGroup = (fn: (g: TabGroup, leaf: Leaf) => void) => (checking: boolean) => {
			const leaf = this.currentLeaf();
			const g = this.groupOf(leaf);
			if (!leaf || !g) return false;
			if (!checking) fn(g, leaf);
			return true;
		};

		this.addCommand({ id: 'add-to-new-group', name: 'Add current tab to new group', checkCallback: withLeaf((l) => this.createGroup(l)) });
		this.addCommand({
			id: 'add-to-group',
			name: 'Add current tab to group…',
			checkCallback: withLeaf((l) => {
				const choices = this.groupsInBar(l).filter((g) => g !== this.groupOf(l));
				if (choices.length === 0) new Notice('No other groups in this tab bar.');
				else new GroupPicker(this.app, choices, (g) => this.addToGroup(l, g)).open();
			}),
		});
		this.addCommand({ id: 'remove-from-group', name: 'Remove current tab from its group', checkCallback: withGroup((_g, l) => this.removeFromGroup(l)) });
		this.addCommand({ id: 'toggle-collapse', name: 'Collapse/expand current group', checkCallback: withGroup((g) => this.toggleCollapsed(g)) });
		this.addCommand({ id: 'edit-group', name: 'Rename / recolor current group', checkCallback: withGroup((g) => new EditGroupModal(this, g).open()) });
		this.addCommand({ id: 'new-tab-in-group', name: 'New tab in current group', checkCallback: withGroup((g) => this.newTabInGroup(g)) });
		this.addCommand({ id: 'ungroup', name: 'Ungroup current group', checkCallback: withGroup((g) => this.ungroup(g)) });
		this.addCommand({ id: 'close-group', name: 'Save and close current group', checkCallback: withGroup((g) => this.closeGroup(g, true)) });
		this.addCommand({ id: 'group-by-folder', name: 'Group all tabs by folder', checkCallback: withLeaf((l) => this.groupByFolder(l)) });
		this.addCommand({ id: 'collapse-others', name: 'Collapse other groups', checkCallback: withGroup((g) => this.collapseOthers(g)) });
		this.addCommand({
			id: 'collapse-all',
			name: 'Collapse all groups',
			callback: () => {
				for (const g of [...this.data.groups]) this.toggleCollapsed(g, true);
			},
		});
		this.addCommand({
			id: 'expand-all',
			name: 'Expand all groups',
			callback: () => {
				for (const g of this.data.groups) g.collapsed = false;
				this.commit();
			},
		});
		this.addCommand({
			id: 'toggle-group-picker',
			name: 'Collapse/expand a group…',
			callback: () => new GroupPicker(this.app, this.data.groups, (g) => this.toggleCollapsed(g)).open(),
		});
		this.addCommand({
			id: 'restore-last-closed',
			name: 'Restore last closed group tabs',
			callback: () => this.restoreLastClosed(),
		});
		this.addCommand({
			id: 'reopen-closed-group',
			name: 'Restore saved group…',
			callback: () => {
				if (this.data.closed.length === 0) new Notice('No saved groups.');
				else new ClosedGroupPicker(this.app, this.data.closed, (cg) => void this.reopenGroup(cg)).open();
			},
		});
	}
}

// ---------------------------------------------------------------------------
// Modals

class EditGroupModal extends Modal {
	constructor(
		private plugin: TabGroupsPlugin,
		private group: TabGroup,
	) {
		super(plugin.app);
	}

	onOpen() {
		const { contentEl, group } = this;
		this.setTitle('Tab group');
		contentEl.addClass('tg-edit');

		const input = contentEl.createEl('input', { type: 'text', placeholder: 'Name this group', value: group.name });
		input.addClass('tg-edit-name');
		input.addEventListener('input', () => {
			group.name = input.value.trim();
			this.plugin.commit();
		});
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				this.close();
			}
		});

		const swatches = contentEl.createDiv({ cls: 'tg-swatches' });
		const draw = () => {
			swatches.empty();
			for (const c of COLORS) {
				const s = swatches.createEl('button', { cls: 'tg-swatch', attr: { 'aria-label': c } });
				s.style.setProperty('--tg-color', COLOR_VARS[c]);
				s.toggleClass('is-selected', c === group.color);
				s.addEventListener('click', () => {
					group.color = c;
					this.plugin.commit();
					draw();
				});
			}
		};
		draw();
		window.setTimeout(() => input.focus(), 0);
	}

	onClose() {
		this.contentEl.empty();
	}
}

class GroupPicker extends SuggestModal<TabGroup> {
	constructor(
		app: App,
		private groups: TabGroup[],
		private onPick: (g: TabGroup) => void,
	) {
		super(app);
		this.setPlaceholder('Pick a tab group');
	}
	getSuggestions(q: string) {
		return this.groups.filter((g) => label(g).toLowerCase().includes(q.toLowerCase()));
	}
	renderSuggestion(g: TabGroup, el: HTMLElement) {
		const row = el.createDiv({ cls: 'tg-suggest' });
		row.createSpan({ cls: 'tg-dot' }).style.setProperty('--tg-color', COLOR_VARS[g.color]);
		row.createSpan({ text: `${label(g)}` });
		row.createSpan({ cls: 'tg-suggest-meta', text: `${g.leafIds.length} tab${g.leafIds.length === 1 ? '' : 's'}${g.collapsed ? ' · collapsed' : ''}` });
	}
	onChooseSuggestion(g: TabGroup) {
		this.onPick(g);
	}
}

class ClosedGroupPicker extends SuggestModal<ClosedGroup> {
	constructor(
		app: App,
		private groups: ClosedGroup[],
		private onPick: (g: ClosedGroup) => void,
	) {
		super(app);
		this.setPlaceholder('Restore a saved tab group');
	}
	getSuggestions(q: string) {
		const s = q.toLowerCase();
		return this.groups.filter((g) => label(g).toLowerCase().includes(s) || g.tabs.some((t) => t.title.toLowerCase().includes(s)));
	}
	renderSuggestion(g: ClosedGroup, el: HTMLElement) {
		const row = el.createDiv({ cls: 'tg-suggest' });
		row.createSpan({ cls: 'tg-dot' }).style.setProperty('--tg-color', COLOR_VARS[g.color]);
		row.createSpan({ text: label(g) });
		row.createSpan({ cls: 'tg-suggest-meta', text: `${g.tabs.length} tabs · ${new Date(g.closedAt).toLocaleString()}` });
		el.createDiv({ cls: 'tg-suggest-tabs', text: g.tabs.map((t) => t.title).join(' · ') });
	}
	onChooseSuggestion(g: ClosedGroup) {
		this.onPick(g);
	}
}

// ---------------------------------------------------------------------------
// Settings

class TabGroupsSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private plugin: TabGroupsPlugin,
	) {
		super(app, plugin);
	}

	getControlValue(key: string): unknown {
		if (key === 'deviceName') return this.plugin.deviceName;
		return this.plugin.data.settings[key as keyof Settings];
	}

	setControlValue(key: string, value: unknown): void {
		if (key === 'deviceName') {
			this.plugin.deviceName = String(value);
			return;
		}
		const s = this.plugin.data.settings;
		if (key === 'maxClosed' && typeof value === 'number') {
			s.maxClosed = value;
			this.plugin.data.closed = this.plugin.data.closed.slice(0, value);
		} else if ((key === 'joinNewTabs' || key === 'editOnCreate' || key === 'autoSaveClosed') && typeof value === 'boolean') {
			s[key] = value;
		} else return;
		this.plugin.settingsChanged();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const others = Object.entries(this.plugin.others);
		return [
			{
				type: 'group',
				heading: 'This device',
				items: [
					{
						name: 'Device name',
						desc: 'Shown on your other devices under “Open on …”. Each device keeps its own open groups; saved and recently closed groups are shared through your vault sync.',
						control: { type: 'text', key: 'deviceName' },
					},
				],
			},
			{
				type: 'list',
				heading: 'Other devices',
				visible: () => Object.keys(this.plugin.others).length > 0,
				emptyState: 'No other devices.',
				items: others.map(([, d]) => {
					const n = d.groups.length;
					return {
						name: d.name,
						desc: `${d.kind} · ${n} open group${n === 1 ? '' : 's'} · last change ${new Date(d.updatedAt).toLocaleString()}`,
					};
				}),
				onDelete: (index: number) => {
					const entry = others[index];
					if (!entry) return;
					this.plugin.forgetDevice(entry[0]);
					this.update();
				},
			},
			{
				type: 'group',
				heading: 'Behavior',
				items: [
					{
						name: 'New tabs join the group they were opened from',
						desc: 'When you open a new tab from a grouped tab and it lands right after the group, add it to the group (like Chrome).',
						control: { type: 'toggle', key: 'joinNewTabs' },
					},
					{
						name: 'Name new groups right away',
						desc: 'Open the name/color editor when you create a group.',
						control: { type: 'toggle', key: 'editOnCreate' },
					},
					{
						name: 'Auto-save closed group tabs',
						desc: 'If grouped tabs get closed outside the plugin (Close all, closing a window, a crash...), keep them under “Recently closed” in the saved-groups dropdown so you can bring them back. Kept for 7 days, up to 20 entries.',
						control: { type: 'toggle', key: 'autoSaveClosed' },
					},
					{
						name: 'Saved groups to remember',
						control: { type: 'slider', key: 'maxClosed', min: 5, max: 100, step: 5 },
					},
					{
						name: 'Forget saved groups',
						desc: `${this.plugin.data.closed.length} saved.`,
						render: (setting) => {
							setting.addButton((b) =>
								b
									.setButtonText('Clear')
									.setDestructive()
									.onClick(() => {
										this.plugin.data.closed = [];
										this.plugin.commit();
										this.update();
									}),
							);
						},
					},
				],
			},
		];
	}
}
