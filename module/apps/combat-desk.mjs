/**
 * Compact combat / NPC desk: a DialogV2 status-and-actions view over one
 * character, opened from the actor sheet header (z/combat-plan.md, step 3).
 *
 * The desk renders read-only status plus declarative actions only. Every
 * button routes through the actor's public roll/wound APIs or through the
 * combat manager API (`game.maelstrom`), which is wired separately; it never
 * writes derived state itself.
 */

import { SYSTEM_ID } from "../constants.mjs";
import { ATTRIBUTES } from "../data/character-data.mjs";
import { woundStatus } from "../wound-service.mjs";

const { DialogV2 } = foundry.applications.api;
const { escapeHTML } = foundry.utils;

/** Referee actions handled by game.maelstrom.manage(actor, action). */
const MANAGE_ACTIONS = ["history", "undo", "bandage", "injury", "downtime", "round", "correction"];
const MANAGE_BUTTONS = {
	history: { icon: "fa-history", label: "History" },
	undo: { icon: "fa-reply", label: "Undo" },
	bandage: { icon: "fa-bandage", label: "Bandage" },
	injury: { icon: "fa-notes-medical", label: "Injury" },
	downtime: { icon: "fa-bed", label: "Downtime" },
	round: { icon: "fa-stopwatch", label: "Round" },
	correction: { icon: "fa-wrench", label: "Correction" }
};

/** Display convention shared with the sheet: 0/null renders blank. */
const zeroBlank = (value) => (Number.isFinite(value) && value !== 0 ? value : "");
const signed = (value) => (Number.isFinite(value) ? `${value > 0 ? "+" : ""}${value}` : "");

const deskTitle = (actor) => `${actor.name} — Combat Desk`;

/**
 * Open the combat desk for an actor. Reuses an already-open window for the
 * same actor instead of stacking dialogs.
 *
 * @param {Actor} actor - a character actor (linked or synthetic token actor)
 * @returns {Promise<CombatDesk|void>} the rendered desk, or void on failure
 */
export async function openCombat(actor) {
	try {
		if (!actor || actor.documentName !== "Actor" || actor.type !== "character") {
			ui.notifications.error("The combat desk needs a Maelstrom character.");
			return;
		}
		if (!actor.isOwner) return;
		const existing = Array.from(foundry.applications.instances.values())
			.find((app) => app instanceof CombatDesk && app.actor?.uuid === actor.uuid);
		if (existing) {
			existing.bringToFront?.();
			return existing;
		}
		const desk = new CombatDesk(actor);
		await desk.render(true);
		return desk;
	} catch (error) {
		console.error("Maelstrom | Failed to open the combat desk", error);
		ui.notifications.error("Could not open the combat desk.");
	}
}

export class CombatDesk extends DialogV2 {
	// Spread the parent's options explicitly: whatever the core constructor
	// merges from the prototype chain, the desk's own defaults must not lose
	// DialogV2's window/content/submit behaviour.
	static DEFAULT_OPTIONS = {
		...DialogV2.DEFAULT_OPTIONS,
		classes: [...(DialogV2.DEFAULT_OPTIONS.classes ?? []), "maelstrom", "combat-desk"],
		position: { width: 540, height: "auto" },
		window: { ...(DialogV2.DEFAULT_OPTIONS.window ?? {}), title: "Combat Desk", resizable: false },
		buttons: [{ action: "dismiss", label: "Close" }],
		actions: {
			...(DialogV2.DEFAULT_OPTIONS.actions ?? {}),
			weaponAttack: CombatDesk.onWeaponAttack,
			weaponDefence: CombatDesk.onWeaponDefence,
			weaponDamage: CombatDesk.onWeaponDamage,
			rollInitiative: CombatDesk.onRollInitiative,
			healWounds: CombatDesk.onHealWounds,
			bleedingDamage: CombatDesk.onBleedingDamage,
			manage: CombatDesk.onManage
		}
	};

	#disposers = [];

	constructor(actor, options = {}) {
		super(foundry.utils.mergeObject({ window: { title: deskTitle(actor) } }, options));
		this.actor = actor;
	}

	/* -------------------------------------------- */
	/* Rendering                                     */
	/* -------------------------------------------- */

	/**
	 * this.options is frozen after construction, and DialogV2 builds its form
	 * from options.content — so rebuild the form on every render with fresh
	 * desk content instead. Mirrors DialogV2#_renderHTML with live content;
	 * like the HTMLElement content path, the markup is trusted, and every
	 * dynamic value in #renderContent is escaped there.
	 */
	async _renderHTML(_context, _options) {
		const content = this.#renderContent();
		const form = document.createElement("form");
		form.className = "dialog-form standard-form";
		form.autocomplete = "off";
		form.innerHTML = `
			${content ? `<div class="dialog-content standard-form">${content}</div>` : ""}
			<footer class="form-footer">${this._renderButtons()}</footer>
		`;
		form.addEventListener("submit", (event) => this._onSubmit(event.submitter, event));
		return form;
	}

	#renderContent() {
		const actor = this.actor;
		const system = actor.system;
		const editable = actor.isOwner;
		const status = woundStatus(actor);

		const encounter = system.encounter && typeof system.encounter === "object" ? system.encounter : null;
		const conditions = (Array.isArray(encounter?.conditions) ? encounter.conditions : [])
			.filter((c) => c && typeof c === "object" && typeof c.label === "string")
			.slice(0, 32);

		const hp = system.hp ?? {};
		const ratio = hp.max > 0 ? hp.value / hp.max : 1;
		const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
		const barClass = ratio <= 0.25 ? " critical" : ratio <= 0.5 ? " hurt" : "";

		const badges = [];
		if (system.isDead) badges.push(["Dead", "dead"]);
		// encounter.down now also reads as unconscious in derived data: one badge
		else if (encounter?.down) badges.push(["Down", "down"]);
		else if (system.isUnconscious) badges.push(["Unconscious", "unconscious"]);
		const badgeHtml = badges.length
			? badges.map(([text, cls]) => `<span class="desk-badge ${cls}">${text}</span>`).join("")
			: "";

		// Slots 0..9 are ordinary wounds; the last slot is bloodloss damage
		const wounds = Array.isArray(system.wounds?.wounds) ? system.wounds.wounds : [];
		const last = wounds.length - 1;
		const woundHtml = wounds.map((value, index) => {
			const tooltip = index === last
				? game.i18n.localize("MAELSTROM.wounds.wounds.bloodloss.damage")
				: game.i18n.format("MAELSTROM.wounds.wounds.index", { index });
			const filled = Number.isFinite(value) && value !== 0;
			const classes = [
				"desk-wound",
				filled ? "filled" : "",
				index === last ? "bloodloss-slot" : ""
			].filter(Boolean).join(" ");
			return `<span class="${classes}" data-tooltip="${escapeHTML(tooltip)}">${escapeHTML(String(zeroBlank(value)))}</span>`;
		}).join("");

		const bleedingCount = system.wounds?.bloodloss;
		const bloodlossDamage = wounds[last];
		const chips = [];
		if (Number.isFinite(bleedingCount) && bleedingCount > 0) {
			chips.push(`<span class="desk-chip bleed" data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.wounds.wounds.bleeding.title"))}">Bleeding ×${bleedingCount}</span>`);
		}
		if (Number.isFinite(bloodlossDamage) && bloodlossDamage > 0) {
			chips.push(`<span class="desk-chip bloodloss" data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.wounds.wounds.bloodloss.damage"))}">Bloodloss ${bloodlossDamage}</span>`);
		}
		const armourBits = [
			system.armour?.armour?.trim() || null,
			Number.isFinite(system.armour?.ar) && system.armour.ar !== 0 ? `AR ${system.armour.ar}` : null,
			Number.isFinite(system.armour?.penalty) && system.armour.penalty !== 0 ? `Penalty ${signed(system.armour.penalty)}` : null
		].filter(Boolean).join(" · ");
		if (armourBits) {
			chips.push(`<span class="desk-chip armour" data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.armour.armour.title"))}">${escapeHTML(armourBits)}</span>`);
		}
		if (Number.isFinite(encounter?.bandage) && encounter.bandage > 0) {
			chips.push(`<span class="desk-chip bandage">Bandage ${encounter.bandage} round${encounter.bandage === 1 ? "" : "s"}</span>`);
		}
		if (Number.isFinite(encounter?.stun) && encounter.stun > 0) {
			chips.push(`<span class="desk-chip stun">Stun ${encounter.stun} round${encounter.stun === 1 ? "" : "s"}</span>`);
		}

		const statusHtml = `
			<section class="desk-status">
				<div class="desk-hp${barClass}">
					<div class="desk-hp-text">
						<strong>${escapeHTML(String(hp.value))} / ${escapeHTML(String(hp.max))}</strong>
						<span data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.wounds.total.title"))}">${escapeHTML(game.i18n.localize("MAELSTROM.wounds.total.header"))}: ${escapeHTML(String(hp.wounds))}</span>
						${badgeHtml}
					</div>
					<div class="desk-hp-bar"><span class="desk-hp-fill" style="width:${pct}%"></span></div>
					<div class="desk-wounds">${woundHtml}</div>
				</div>
				${chips.length ? `<div class="desk-chips">${chips.join("")}</div>` : ""}
			</section>`;

		const conditionsHtml = conditions.length ? `
			<section class="desk-conditions">
				<h3 class="desk-heading">Timed injuries &amp; conditions</h3>
				<ul>${conditions.map((condition) => {
					const detail = [
						condition.attribute ? `${escapeHTML(attributeName(condition.attribute))} ${escapeHTML(signed(condition.modifier))}` : escapeHTML(signed(condition.modifier)),
						condition.rounds > 0 ? `${condition.rounds} round${condition.rounds === 1 ? "" : "s"}` : "no expiry"
					].filter(Boolean).join(" · ");
					return `<li class="desk-condition"><strong>${escapeHTML(condition.label)}</strong><span class="detail">${detail}</span></li>`;
				}).join("")}</ul>
			</section>` : "";

		const woundReady = status === "ready";
		const canHeal = editable && woundReady && hp.wounds > 0;
		const canBleed = editable && woundReady && Number.isFinite(bleedingCount) && bleedingCount > 0;
		const statusLine = woundReady ? "" : `<p role="status" class="desk-wound-status">${escapeHTML(game.i18n.localize(statusKey(status)))}</p>`;
		const controlsHtml = `
			<section class="desk-controls">
				<div class="desk-buttons">
					${textButton("rollInitiative", "fa-bolt", "Initiative", editable, game.i18n.localize("MAELSTROM.initiative.roll.title"))}
					${textButton("healWounds", "fa-stethoscope", "Heal wounds", canHeal, game.i18n.localize("MAELSTROM.wounds.heal.one"))}
					${textButton("bleedingDamage", "fa-droplet", "Bleed", canBleed, game.i18n.localize("MAELSTROM.wounds.wounds.bleeding.damage.one.round"))}
				</div>
				${statusLine}
			</section>`;

		const weapons = actor.items
			.filter((item) => item.type === "weapon")
			.sort((a, b) => a.sort - b.sort);
		const weaponsHtml = weapons.length ? `
			<section class="desk-weapons">
				<h3 class="desk-heading">${escapeHTML(game.i18n.localize("MAELSTROM.weapons.header"))}</h3>
				<table class="weapons">
					<thead>
					<tr>
						<td>${escapeHTML(game.i18n.localize("MAELSTROM.weapons.column.weapon.title"))}</td>
						<td>${escapeHTML(game.i18n.localize("MAELSTROM.weapons.column.as.title"))}</td>
						<td>${escapeHTML(game.i18n.localize("MAELSTROM.weapons.column.ds.title"))}</td>
						<td>${escapeHTML(game.i18n.localize("MAELSTROM.weapons.column.damage.title"))}</td>
						<td></td>
					</tr>
					</thead>
					<tbody>
					${weapons.map((item) => {
						const canDamage = editable && !!item.system.damage?.trim();
						return `<tr class="item" data-item-id="${escapeHTML(item.id)}">
							<td class="left-align-text">${escapeHTML(item.name)}</td>
							<td>${escapeHTML(String(zeroBlank(item.system.as)))}</td>
							<td>${escapeHTML(String(zeroBlank(item.system.ds)))}</td>
							<td class="left-align-text">${escapeHTML(item.system.damage ?? "")}</td>
							<td class="desk-weapon-actions">
								${iconButton("weaponAttack", "fa-crosshairs", editable, "Targeted attack against the current target", item.id)}
								${iconButton("weaponDefence", "fa-shield-alt", editable, game.i18n.localize("MAELSTROM.weapons.roll.defence"), item.id)}
								${canDamage
									? iconButton("weaponDamage", "fa-dice-d20", true, game.i18n.localize("MAELSTROM.weapons.roll.damage"), item.id)
									: `<i class="fas fa-dice-d20 disabled"></i>`}
							</td>
						</tr>`;
					}).join("")}
					</tbody>
				</table>
			</section>` : "";

		const gmHtml = game.user.isGM ? `
			<section class="desk-gm">
				<h3 class="desk-heading">Referee</h3>
				<div class="desk-buttons">
					${MANAGE_ACTIONS.map((action) => {
						const { icon, label } = MANAGE_BUTTONS[action];
						return `<button type="button" class="desk-btn" data-action="manage" data-manage-action="${action}"
							data-tooltip="Referee action: ${escapeHTML(label)}"><i class="fas ${icon}" aria-hidden="true"></i>${label}</button>`;
					}).join("")}
				</div>
			</section>` : "";

		return `<div class="desk-root">${statusHtml}${conditionsHtml}${controlsHtml}${weaponsHtml}${gmHtml}</div>`;
	}

	/* -------------------------------------------- */
	/* Update hooks (re-render only when relevant)  */
	/* -------------------------------------------- */

	async _onRender(context, options) {
		await super._onRender(context, options);
		if (this.#disposers.length) return;

		const isMine = (actor) => actor?.uuid === this.actor.uuid;
		const isOwned = (item) => item?.parent?.uuid === this.actor.uuid;
		const rerender = () => {
			if (!this.rendered) return;
			this.options.window.title = deskTitle(this.actor);
			try {
				this.render().catch((error) => console.error("Maelstrom | Combat desk re-render failed", error));
			} catch (error) {
				console.error("Maelstrom | Combat desk re-render failed", error);
			}
		};
		const on = (hook, callback) => {
			const id = Hooks.on(hook, callback);
			this.#disposers.push(() => Hooks.off(hook, id));
		};

		on("updateActor", (actor, change) => {
			// system covers wounds/derived HP, encounter state, armour and
			// initiative; ownership changes re-gate the owner controls
			if (isMine(actor) && (change?.system || change?.name !== undefined
				|| change?.img !== undefined || change?.ownership !== undefined)) rerender();
		});
		on("deleteActor", (actor) => {
			if (isMine(actor)) this.close();
		});
		on("createItem", (item) => {
			if (isOwned(item)) rerender();
		});
		on("updateItem", (item, change) => {
			if (isOwned(item) && (change?.system || change?.name !== undefined || change?.sort !== undefined)) rerender();
		});
		on("deleteItem", (item) => {
			if (isOwned(item)) rerender();
		});
		on("maelstromWoundStatus", (actor) => {
			if (isMine(actor)) rerender();
		});
		on("maelstromWoundResult", (actor) => {
			if (isMine(actor)) rerender();
		});
	}

	async _onClose(options) {
		for (const dispose of this.#disposers.splice(0)) dispose();
		return super._onClose(options);
	}

	/* -------------------------------------------- */
	/* Actions                                       */
	/* -------------------------------------------- */

	/** Owner guard (re-checked on every click: permissions can change live). */
	#canAct() {
		return this.actor.isOwner;
	}

	async #run(action, errorPrefix = "Combat desk action failed") {
		try {
			return await action();
		} catch (error) {
			console.error(`Maelstrom | ${errorPrefix}`, error);
			if (!error?.notified) ui.notifications.error(escapeHTML(error.message || errorPrefix));
		}
	}

	/** Wound changes report their coordinator state instead of a generic error. */
	async #runWound(action) {
		try {
			return await action();
		} catch (error) {
			const key = error?.code === "unavailable"
				? "MAELSTROM.wounds.journal.offline"
				: `MAELSTROM.wounds.coordinator.${error?.code ?? "retryableWrite"}`;
			if (!error?.notified) {
				ui.notifications.warn(game.i18n.has(key)
					? game.i18n.localize(key)
					: game.i18n.localize("MAELSTROM.wounds.journal.offline"));
			}
			console.error("Maelstrom | Wound change from the combat desk failed", error);
		}
	}

	/** Round automation is optional and may not be registered yet (step 4). */
	#autoRounds() {
		try {
			return game.settings.get(SYSTEM_ID, "autoRounds") === true;
		} catch {
			return false;
		}
	}

	/** @this {CombatDesk} */
	static onWeaponAttack(event, target) {
		if (!this.#canAct()) return;
		const item = this.actor.items.get(target.dataset.itemId);
		if (!item) return;
		const attack = game.maelstrom?.attack;
		if (typeof attack !== "function") {
			ui.notifications.warn(game.i18n.localize("MAELSTROM.check.combatDesk.unavailable"));
			return;
		}
		return this.#run(() => attack(this.actor, item), "Targeted attack failed");
	}

	/** @this {CombatDesk} */
	static onWeaponDefence(event, target) {
		if (!this.#canAct()) return;
		const item = this.actor.items.get(target.dataset.itemId);
		if (!item) return;
		return this.#run(() => this.actor.rollAttribute(item.system.attributes.defence, {
			modifiers: [item.system.ds],
			itemName: item.name
		}), "Defence roll failed");
	}

	/** @this {CombatDesk} */
	static onWeaponDamage(event, target) {
		if (!this.#canAct()) return;
		const item = this.actor.items.get(target.dataset.itemId);
		if (!item) return;
		return this.#run(() => this.actor.rollItemDamage(item.name, item.system.damage), "Damage roll failed");
	}

	/** @this {CombatDesk} */
	static onRollInitiative() {
		if (!this.#canAct()) return;
		return this.#run(() => this.actor.rollActorInitiative(), "Initiative roll failed");
	}

	/** @this {CombatDesk} */
	static onHealWounds() {
		if (!this.#canAct() || woundStatus(this.actor) !== "ready") return;
		return this.#runWound(() => this.actor.healAllWoundsByOne());
	}

	/** @this {CombatDesk} */
	static async onBleedingDamage() {
		if (!this.#canAct() || woundStatus(this.actor) !== "ready") return;
		// With round automation active the tracker also ticks bleeding: confirm
		// so the explicit tick is a deliberate extra, never an accident (plan).
		if (this.#autoRounds()) {
			const confirmed = await DialogV2.confirm({
				window: { title: game.i18n.localize("MAELSTROM.check.bleed.warning.title") },
				content: `<p>${escapeHTML(game.i18n.localize("MAELSTROM.check.bleed.warning.content"))}</p>`
			});
			if (!confirmed) return;
		}
		return this.#runWound(() => this.actor.sufferBleedingDamage());
	}

	/** @this {CombatDesk} */
	static onManage(event, target) {
		if (!game.user.isGM) return;
		const action = target.dataset.manageAction;
		if (!MANAGE_ACTIONS.includes(action)) return;
		const manage = game.maelstrom?.manage;
		if (typeof manage !== "function") {
			ui.notifications.warn(game.i18n.localize("MAELSTROM.check.combatDesk.unavailable"));
			return;
		}
		return this.#run(() => manage(this.actor, action), `Referee action '${action}' failed`);
	}
}

/** Coordinator status message for the current wound state. */
function statusKey(status) {
	if (status === "pending") return "MAELSTROM.wounds.journal.pending";
	if (status === "blocked") return "MAELSTROM.wounds.journal.blocked";
	if (status === "invalidJournal") return "MAELSTROM.wounds.coordinator.invalidJournal";
	return "MAELSTROM.wounds.journal.offline";
}

/** Localized attribute name for a condition, falling back to the raw key. */
function attributeName(key) {
	return ATTRIBUTES.includes(key)
		? game.i18n.localize(`MAELSTROM.attribute.name.${key}`)
		: key;
}

function textButton(action, icon, text, enabled, tooltip) {
	const tip = escapeHTML(tooltip || text);
	const label = `<i class="fas ${icon}" aria-hidden="true"></i>${escapeHTML(text)}`;
	return `<button type="button" class="desk-btn" data-action="${action}" data-tooltip="${tip}"${enabled ? "" : " disabled"}>${label}</button>`;
}

function iconButton(action, icon, enabled, tooltip, itemId) {
	const tip = escapeHTML(tooltip);
	if (!enabled) return `<i class="fas ${icon} disabled" data-tooltip="${tip}"></i>`;
	return `<button type="button" class="item-control desk-icon" data-action="${action}" data-item-id="${escapeHTML(itemId)}" data-tooltip="${tip}"><i class="fas ${icon}" aria-hidden="true"></i></button>`;
}
