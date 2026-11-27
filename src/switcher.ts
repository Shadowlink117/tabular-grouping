// Phone tab switcher (the grid of tab cards behind the tab-count button), Brave-mobile style:
//  - an expanded group gets a colored header row above its cards, and its cards get a colored ring;
//  - a collapsed group is shown as one "group card" (mini tiles of its tabs) in place of its cards.
//
// Obsidian's MobileTabSwitcher (app.mobileTabSwitcher, undocumented) is created once and reused:
// show() attaches it to <body>, hide() detaches it, and render() rebuilds each tab bar's card
// container with setChildrenInPlace, which throws out anything that isn't a card. So instead of
// watching the DOM we wrap render() and redraw our bits in the same task: nothing ever flashes.
//
// Its drag-to-reorder counts only *visible* cards, so we also wrap moveTab() to translate the
// indices when cards are hidden inside a collapsed group.

import { Menu, setIcon } from 'obsidian';

export interface CardGroup {
	id: string;
	name: string;
	/** CSS color value. */
	color: string;
	colorName: string;
	collapsed: boolean;
	leafIds: string[];
}

export interface SwitcherHost {
	groups(): CardGroup[];
	titleOf(leafId: string): string;
	activeLeafId(): string | null;
	toggle(groupId: string): void;
	groupMenu(groupId: string): Menu | null;
	saveAndClose(groupId: string): void;
	switcherMenu(): Menu;
	/** A card was dragged to a new spot (so group membership follows the drop position). */
	noteMoved(leafId: string): void;
}

interface TabsLike {
	children: { id: string }[];
}
interface DropTarget {
	listEl: HTMLElement;
	index: number;
}
interface MobileTabSwitcher {
	isVisible: boolean;
	containerEl: HTMLElement;
	menuBarEl?: HTMLElement;
	groupContainers: Map<TabsLike, HTMLElement>;
	tabPreviews: Map<string, { containerEl: HTMLElement }>;
	render: (this: MobileTabSwitcher, scroll?: boolean) => void;
	moveTab: (this: MobileTabSwitcher, from: TabsLike, index: number, to: DropTarget) => void;
	getTabGroup(listEl: HTMLElement): TabsLike | null;
}

const LONG_PRESS_MS = 450;

/**
 * Long-press (touch) or right-click opens `open`. The click that follows a long-press is swallowed.
 * Returns a cleanup function.
 */
export function onLongPress(el: HTMLElement, open: (pos: { x: number; y: number }) => void): () => void {
	let timer: number | null = null;
	let start: { x: number; y: number } | null = null;
	let firedAt = 0;
	const cancel = () => {
		if (timer !== null) window.clearTimeout(timer);
		timer = null;
	};
	const touchstart = (e: TouchEvent) => {
		const t = e.touches[0];
		if (!t || e.touches.length > 1) return cancel();
		start = { x: t.clientX, y: t.clientY };
		cancel();
		timer = window.setTimeout(() => {
			timer = null;
			firedAt = Date.now();
			open(start!);
		}, LONG_PRESS_MS);
	};
	const touchmove = (e: TouchEvent) => {
		const t = e.touches[0];
		if (t && start && Math.hypot(t.clientX - start.x, t.clientY - start.y) > 10) cancel();
	};
	const contextmenu = (e: MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		if (Date.now() - firedAt < 800) return; // the touch long-press already opened it
		firedAt = Date.now();
		open({ x: e.clientX, y: e.clientY });
	};
	const click = (e: MouseEvent) => {
		if (Date.now() - firedAt < 800) {
			e.preventDefault();
			e.stopImmediatePropagation();
		}
	};
	el.addEventListener('touchstart', touchstart, { passive: true });
	el.addEventListener('touchmove', touchmove, { passive: true });
	el.addEventListener('touchend', cancel);
	el.addEventListener('touchcancel', cancel);
	el.addEventListener('contextmenu', contextmenu);
	el.addEventListener('click', click, true);
	return () => {
		cancel();
		el.removeEventListener('touchstart', touchstart);
		el.removeEventListener('touchmove', touchmove);
		el.removeEventListener('touchend', cancel);
		el.removeEventListener('touchcancel', cancel);
		el.removeEventListener('contextmenu', contextmenu);
		el.removeEventListener('click', click, true);
	};
}

const CARD_CLASSES = ['tg-card', 'tg-card-hidden', 'tg-card-first', 'tg-card-last'];

export class PhoneSwitcher {
	private sw: MobileTabSwitcher | null = null;
	private unpatch: (() => void) | null = null;
	/** Our elements, keyed "h:<group>" (header) / "c:<group>" (collapsed card). They live as long as the plugin. */
	private els = new Map<string, HTMLElement>();
	private button: HTMLElement | null = null;
	/** Leaves whose cards are hidden in a collapsed group (Obsidian's drag indices skip them). */
	private hidden = new Set<string>();
	private marked = new Set<HTMLElement>();

	constructor(private host: SwitcherHost) {}

	/** Hook into Obsidian's tab switcher. Returns false if it isn't there (desktop, or internals changed). */
	start(sw: unknown): boolean {
		const s = sw as MobileTabSwitcher | undefined;
		if (!s || typeof s.render !== 'function' || typeof s.moveTab !== 'function' || !(s.tabPreviews instanceof Map)) return false;
		this.sw = s;
		const isOurs = (x: MobileTabSwitcher) => x === this.sw;
		const decorate = (scroll: boolean) => this.decorate(scroll);
		const translate = (x: MobileTabSwitcher, from: TabsLike, index: number, to: DropTarget) =>
			this.translateMove(x, from, index, to);
		const noteMoved = (id: string) => this.host.noteMoved(id);
		const proto = Object.getPrototypeOf(s) as MobileTabSwitcher;
		const origRender = proto.render;
		const origMove = proto.moveTab;
		proto.render = function (this: MobileTabSwitcher, ...args: [boolean?]) {
			const out = origRender.apply(this, args);
			if (isOurs(this)) {
				try {
					decorate(!!args[0]);
				} catch (e) {
					console.error('[tabular-grouping] switcher', e);
				}
			}
			return out;
		};
		proto.moveTab = function (this: MobileTabSwitcher, from: TabsLike, index: number, to: DropTarget) {
			if (!isOurs(this)) return origMove.call(this, from, index, to);
			const fixed = translate(this, from, index, to);
			if (!fixed) return origMove.call(this, from, index, to);
			noteMoved(fixed.leafId);
			return origMove.call(this, from, fixed.from, { ...to, listEl: to.listEl, index: fixed.to });
		};
		this.unpatch = () => {
			proto.render = origRender;
			proto.moveTab = origMove;
		};
		if (s.isVisible) this.decorate(false);
		return true;
	}

	stop() {
		this.unpatch?.();
		this.unpatch = null;
		for (const el of this.els.values()) el.remove();
		this.els.clear();
		this.button?.remove();
		this.button = null;
		for (const card of this.marked) {
			card.removeClasses(CARD_CLASSES);
			card.style.removeProperty('--tg-color');
		}
		this.marked.clear();
		this.sw = null;
	}

	/** Groups changed: redraw if the switcher is open. */
	refresh() {
		if (this.sw?.isVisible) this.decorate(false);
	}

	/**
	 * Obsidian gives indices among visible cards. Turn them into real tab indices.
	 * Returns null when nothing is hidden (indices are already right).
	 */
	private translateMove(s: MobileTabSwitcher, from: TabsLike, index: number, to: DropTarget) {
		const target = s.getTabGroup(to.listEl);
		const visible = (list: { id: string }[]) => list.filter((l) => !this.hidden.has(l.id));
		const moved = visible(from.children)[index];
		if (!moved || !target) return null;
		if (this.hidden.size === 0) return { leafId: moved.id, from: index, to: to.index };
		const realFrom = from.children.indexOf(moved);
		const rest = target.children.filter((l) => l !== moved);
		const restVisible = visible(rest);
		let realTo: number;
		if (to.index < restVisible.length) realTo = rest.indexOf(restVisible[to.index]);
		else {
			const last = restVisible[restVisible.length - 1];
			realTo = last ? rest.indexOf(last) + 1 : rest.length;
		}
		return { leafId: moved.id, from: realFrom, to: realTo };
	}

	private decorate(scroll: boolean) {
		const s = this.sw;
		if (!s) return;
		this.decorateButton(s);
		const groups = this.host.groups();
		const wanted = new Set<string>();
		const hidden = new Set<string>();
		const marked = new Set<HTMLElement>();

		for (const [parent, container] of s.groupContainers) {
			const cards = parent.children
				.map((l) => ({ id: l.id, el: s.tabPreviews.get(l.id)?.containerEl }))
				.filter((c): c is { id: string; el: HTMLElement } => !!c.el && c.el.parentElement === container);
			const cardOf = new Map(cards.map((c) => [c.id, c.el]));

			// Card size for our collapsed-group card. offsetWidth ignores the open animation's scale().
			const sample = cards.find((c) => !c.el.hasClass('tg-card-hidden'))?.el;
			if (sample && sample.offsetWidth > 0) {
				container.style.setProperty('--tg-card-w', `${sample.offsetWidth}px`);
				const preview = sample.querySelector<HTMLElement>('.mobile-tab-preview');
				if (preview && preview.offsetHeight > 0) container.style.setProperty('--tg-preview-h', `${preview.offsetHeight}px`);
			}

			for (const g of groups) {
				const members = g.leafIds.map((id) => cardOf.get(id)).filter((c): c is HTMLElement => !!c);
				if (members.length === 0) continue;
				members.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
				members.forEach((card, i) => {
					marked.add(card);
					const want = new Set(['tg-card']);
					if (g.collapsed) want.add('tg-card-hidden');
					if (i === 0) want.add('tg-card-first');
					if (i === members.length - 1) want.add('tg-card-last');
					for (const c of CARD_CLASSES) if (card.hasClass(c) !== want.has(c)) card.toggleClass(c, want.has(c));
					if (card.style.getPropertyValue('--tg-color') !== g.color) card.style.setProperty('--tg-color', g.color);
				});
				if (g.collapsed) for (const id of g.leafIds) if (cardOf.has(id)) hidden.add(id);

				const key = `${g.collapsed ? 'c' : 'h'}:${g.id}`;
				wanted.add(key);
				let el = this.els.get(key);
				if (!el) {
					el = g.collapsed ? this.makeGroupCard(g.id) : this.makeHeader(g.id);
					this.els.set(key, el);
				}
				if (g.collapsed) {
					this.updateGroupCard(el, g);
					// The collapsed card takes the group's place in the grid, like any tab card.
					if (el.nextElementSibling !== members[0]) members[0].insertAdjacentElement('beforebegin', el);
				} else {
					this.updateHeader(el, g, members.length);
					// The label lives inside the group's first card, so the grid keeps flowing two cards
					// per row. A full-width header row here left half-empty rows and stacked small
					// groups down the left side.
					const host = members[0].querySelector<HTMLElement>('.mobile-tab-preview') ?? members[0];
					if (el.parentElement !== host || el.nextElementSibling) host.appendChild(el);
				}
			}
		}
		for (const card of this.marked) {
			if (marked.has(card)) continue;
			card.removeClasses(CARD_CLASSES);
			card.style.removeProperty('--tg-color');
		}
		this.marked = marked;
		this.hidden = hidden;
		for (const [key, el] of this.els) {
			if (wanted.has(key)) continue;
			el.remove();
			this.els.delete(key);
		}

		// Obsidian scrolled the active card into view before we added headers; do it again.
		if (scroll) {
			const active = this.host.activeLeafId();
			const g = active ? groups.find((x) => x.leafIds.includes(active)) : undefined;
			const el = g?.collapsed ? this.els.get(`c:${g.id}`) : active ? s.tabPreviews.get(active)?.containerEl : undefined;
			el?.scrollIntoView({ block: 'nearest' });
		}
	}

	/** A "tab groups" button in the switcher's bottom bar, next to Obsidian's "+". */
	private decorateButton(s: MobileTabSwitcher) {
		const bar = s.menuBarEl ?? s.containerEl.querySelector<HTMLElement>('.mobile-tab-switcher-menubar');
		const spacer = bar?.querySelector<HTMLElement>('.mobile-tab-switcher-menu-spacer');
		if (!spacer) return;
		// Never more than one, whatever happened before.
		for (const extra of Array.from(spacer.querySelectorAll('.tg-switcher-button'))) if (extra !== this.button) extra.remove();
		if (this.button?.parentElement === spacer) return;
		const btn = this.button ?? createDiv({ cls: 'tg-switcher-button clickable-icon', attr: { 'aria-label': 'Tab groups' } });
		if (!this.button) {
			setIcon(btn, 'group');
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				const r = btn.getBoundingClientRect();
				this.host.switcherMenu().showAtPosition({ x: r.left, y: r.top });
			});
		}
		spacer.addClass('tg-has-button');
		spacer.appendChild(btn);
		this.button = btn;
	}

	private makeHeader(id: string): HTMLElement {
		const el = createDiv({ cls: 'tg-card-header' });
		// Sits on top of a tab card: keep touches here from also opening, dragging or long-pressing the card.
		for (const type of ['touchstart', 'touchend', 'pointerdown', 'mousedown'] as const)
			el.addEventListener(type, (e) => e.stopPropagation());
		el.addEventListener('click', (e) => {
			e.stopPropagation();
			if ((e.target as HTMLElement).closest('.tg-card-header-more')) return;
			this.host.toggle(id);
		});
		onLongPress(el, (pos) => this.host.groupMenu(id)?.showAtPosition(pos));
		return el;
	}

	private updateHeader(el: HTMLElement, g: CardGroup, count: number) {
		if (el.style.getPropertyValue('--tg-color') !== g.color) el.style.setProperty('--tg-color', g.color);
		el.dataset.color = g.colorName;
		const sig = `${g.name}\u0000${count}`;
		if (el.dataset.sig === sig) return;
		el.dataset.sig = sig;
		el.empty();
		el.createSpan({ cls: 'tg-dot' });
		el.createSpan({ cls: 'tg-card-header-name', text: g.name || 'Unnamed group' });
		el.createSpan({ cls: 'tg-card-header-count', text: String(count) });
		el.setAttr('aria-label', `${g.name || 'Unnamed group'}, ${count} tab${count === 1 ? '' : 's'}. Tap to collapse.`);
		const more = el.createSpan({ cls: 'tg-card-header-more clickable-icon', attr: { 'aria-label': 'Group options' } });
		setIcon(more, 'more-horizontal');
		more.addEventListener('click', (e) => {
			e.stopPropagation();
			const r = more.getBoundingClientRect();
			this.host.groupMenu(g.id)?.showAtPosition({ x: r.left, y: r.bottom });
		});
	}

	private makeGroupCard(id: string): HTMLElement {
		const el = createDiv({ cls: 'tg-group-card' });
		el.addEventListener('click', (e) => {
			e.stopPropagation();
			if ((e.target as HTMLElement).closest('.tg-group-card-close')) return;
			this.host.toggle(id);
		});
		onLongPress(el, (pos) => this.host.groupMenu(id)?.showAtPosition(pos));
		return el;
	}

	private updateGroupCard(el: HTMLElement, g: CardGroup) {
		if (el.style.getPropertyValue('--tg-color') !== g.color) el.style.setProperty('--tg-color', g.color);
		el.dataset.color = g.colorName;
		const titles = g.leafIds.map((id) => this.host.titleOf(id));
		const sig = `${g.name}\u0000${titles.join('\u0001')}`;
		if (el.dataset.sig === sig) return;
		el.dataset.sig = sig;
		el.empty();
		const preview = el.createDiv({ cls: 'tg-group-card-preview' });
		const close = preview.createDiv({ cls: 'tg-group-card-close', attr: { 'aria-label': 'Save and close group' } });
		setIcon(close, 'x');
		close.addEventListener('click', (e) => {
			e.stopPropagation();
			this.host.saveAndClose(g.id);
		});
		const tiles = preview.createDiv({ cls: 'tg-group-card-tiles' });
		const shown = titles.length > 4 ? titles.slice(0, 3) : titles;
		for (const t of shown) tiles.createDiv({ cls: 'tg-group-card-tile', text: t || 'New tab' });
		if (titles.length > 4) tiles.createDiv({ cls: 'tg-group-card-tile mod-more', text: `+${titles.length - 3}` });
		const title = el.createDiv({ cls: 'tg-group-card-title' });
		title.createSpan({ cls: 'tg-dot' });
		title.createSpan({ text: `${g.name || 'Unnamed group'} (${titles.length})` });
	}
}
