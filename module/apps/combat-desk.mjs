/**
 * Compact combat / NPC desk: a DialogV2 status-and-actions view over one
 * character, opened from the actor sheet header (z/combat-plan.md, step 3).
 *
 * The desk renders read-only status plus declarative actions only. Every
 * button routes through the actor's public roll/wound APIs or through the
 * combat manager API (`game.maelstrom`), which is wired separately; it never
 * writes derived state itself.
 */

import { canHeal } from "../encounter.mjs";
import { escapeHTML, formatSigned, zeroBlank } from "../display.mjs";
import { MANAGE_ACTIONS, manageActions, conditionTarget, confirmManualBleed } from "./recovery.mjs";
import { woundStatus, woundErrorText, actionErrorText, isActiveGM } from "../wound-service.mjs";

const { DialogV2 } = foundry.applications.api;

const deskTitle = (actor) => game.i18n.format("MAELSTROM.desk.titleFor", { name: actor.name });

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
			ui.notifications.error(game.i18n.localize("MAELSTROM.desk.needsCharacter"));
			return;
		}
		if (!actor.isOwner) return;
		// Core keeps a closing window registered until its animation ends.
		const existing = Array.from(foundry.applications.instances.values())
			.find((app) => app instanceof CombatDesk && app.actor?.uuid === actor.uuid
				&& app.state > DialogV2.RENDER_STATES.NONE);
		if (existing) {
			existing.bringToFront?.();
			return existing;
		}
		const desk = new CombatDesk(actor);
		await desk.render(true);
		return desk;
	} catch (error) {
		console.error("Maelstrom | Failed to open the combat desk", error);
		ui.notifications.error(game.i18n.localize("MAELSTROM.desk.openFailed"));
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
		window: { ...(DialogV2.DEFAULT_OPTIONS.window ?? {}), title: "MAELSTROM.desk.name", resizable: false },
		buttons: [{ action: "dismiss", label: "MAELSTROM.combat.close" }],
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
		if (!actor.isOwner) return "";
		const system = actor.system;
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
		if (system.isDead) badges.push([game.i18n.localize("MAELSTROM.combat.dead"), "dead"]);
		// encounter.down now also reads as unconscious in derived data: one badge
		else if (encounter?.down) badges.push([game.i18n.localize("MAELSTROM.desk.down"), "down"]);
		else if (system.isUnconscious) badges.push([game.i18n.localize("MAELSTROM.combat.unconscious"), "unconscious"]);
		const badgeHtml = badges.map(([text, cls]) => `<span class="desk-badge ${cls}">${escapeHTML(text)}</span>`).join("");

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
			return `<span class="${classes}" data-tooltip="${escapeHTML(tooltip)}">${escapeHTML(zeroBlank(value))}</span>`;
		}).join("");

		const bleedingCount = system.wounds?.bloodloss;
		const bloodlossDamage = wounds[last];
		const chips = [];
		if (Number.isFinite(bleedingCount) && bleedingCount > 0) {
			chips.push(`<span class="desk-chip bleed" data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.wounds.wounds.bleeding.title"))}">${escapeHTML(game.i18n.format("MAELSTROM.desk.bleeding", { count: bleedingCount }))}</span>`);
		}
		if (Number.isFinite(bloodlossDamage) && bloodlossDamage > 0) {
			chips.push(`<span class="desk-chip bloodloss" data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.wounds.wounds.bloodloss.damage"))}">${escapeHTML(game.i18n.format("MAELSTROM.desk.bloodloss", { damage: bloodlossDamage }))}</span>`);
		}
		const armourBits = [
			system.armour?.armour?.trim() || null,
			Number.isFinite(system.armour?.ar) && system.armour.ar !== 0 ? game.i18n.format("MAELSTROM.desk.armourRating", { value: system.armour.ar }) : null,
			Number.isFinite(system.armour?.penalty) && system.armour.penalty !== 0 ? game.i18n.format("MAELSTROM.desk.armourPenalty", { value: formatSigned(system.armour.penalty) }) : null
		].filter(Boolean).join(" · ");
		if (armourBits) {
			chips.push(`<span class="desk-chip armour" data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.armour.armour.title"))}">${escapeHTML(armourBits)}</span>`);
		}
		if (Number.isFinite(encounter?.bandage) && encounter.bandage > 0) {
			chips.push(`<span class="desk-chip bandage">${escapeHTML(game.i18n.format("MAELSTROM.desk.bandage", { rounds: roundCount(encounter.bandage) }))}</span>`);
		}
		if (Number.isFinite(encounter?.stun) && encounter.stun > 0) {
			chips.push(`<span class="desk-chip stun">${escapeHTML(game.i18n.format("MAELSTROM.desk.stun", { rounds: roundCount(encounter.stun) }))}</span>`);
		}

		const statusHtml = `
			<section class="desk-status">
				<div class="desk-hp${barClass}">
					<div class="desk-hp-text">
						<strong>${escapeHTML(hp.value)} / ${escapeHTML(hp.max)}</strong>
						<span data-tooltip="${escapeHTML(game.i18n.localize("MAELSTROM.wounds.total.title"))}">${escapeHTML(game.i18n.localize("MAELSTROM.wounds.total.header"))}: ${escapeHTML(hp.wounds)}</span>
						${badgeHtml}
					</div>
					<div class="desk-hp-bar"><span class="desk-hp-fill" style="width:${pct}%"></span></div>
					<div class="desk-wounds">${woundHtml}</div>
				</div>
				${chips.length ? `<div class="desk-chips">${chips.join("")}</div>` : ""}
			</section>`;

		const conditionsHtml = conditions.length ? `
			<section class="desk-conditions">
				<h3 class="desk-heading">${escapeHTML(game.i18n.localize("MAELSTROM.desk.conditions"))}</h3>
				<ul>${conditions.map((condition) => {
					const detail = [
						condition.attribute ? `${escapeHTML(conditionTarget(condition.attribute))} ${escapeHTML(formatSigned(condition.modifier))}` : escapeHTML(formatSigned(condition.modifier)),
						condition.rounds > 0 ? escapeHTML(roundCount(condition.rounds)) : escapeHTML(game.i18n.localize("MAELSTROM.desk.noExpiry"))
					].filter(Boolean).join(" · ");
					return `<li class="desk-condition"><strong>${escapeHTML(condition.label)}</strong><span class="detail">${detail}</span></li>`;
				}).join("")}</ul>
			</section>` : "";

		const woundReady = status === "ready";
		const healable = woundReady && canHeal({ wounds, encounter });
		const canBleed = woundReady && Number.isFinite(bleedingCount) && bleedingCount > 0;
		const statusLine = woundReady ? "" : `<p role="status" class="desk-wound-status">${escapeHTML(game.i18n.localize(statusKey(status)))}</p>`;
		const controlsHtml = `
			<section class="desk-controls">
				<div class="desk-buttons">
					${textButton("rollInitiative", "fa-bolt", game.i18n.localize("MAELSTROM.initiative.header"), true, game.i18n.localize("MAELSTROM.initiative.roll.title"))}
					${textButton("healWounds", "fa-stethoscope", game.i18n.localize("MAELSTROM.desk.heal"), healable, game.i18n.localize("MAELSTROM.wounds.heal.one"))}
					${textButton("bleedingDamage", "fa-droplet", game.i18n.localize("MAELSTROM.desk.bleed"), canBleed, game.i18n.localize("MAELSTROM.wounds.wounds.bleeding.damage.one.round"))}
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
						const canDamage = !!item.system.damage?.trim();
						return `<tr class="item" data-item-id="${escapeHTML(item.id)}">
							<td class="left-align-text">${escapeHTML(item.name)}</td>
							<td>${escapeHTML(zeroBlank(item.system.as))}</td>
							<td>${escapeHTML(zeroBlank(item.system.ds))}</td>
							<td class="left-align-text">${escapeHTML(item.system.damage ?? "")}</td>
							<td class="desk-weapon-actions">
								${iconButton("weaponAttack", "fa-crosshairs", game.i18n.localize("MAELSTROM.desk.attackTarget"), item.id)}
								${iconButton("weaponDefence", "fa-shield-alt", game.i18n.localize("MAELSTROM.weapons.roll.defence"), item.id)}
								${canDamage
									? iconButton("weaponDamage", "fa-dice-d20", game.i18n.localize("MAELSTROM.weapons.roll.damage"), item.id)
									: `<i class="fas fa-dice-d20 disabled"></i>`}
							</td>
						</tr>`;
					}).join("")}
					</tbody>
				</table>
			</section>` : "";

		// Only the active GM can repair, so another GM is offered nothing for an unreadable history.
		const invalid = status === "invalidJournal";
		const gmHtml = game.user.isGM && (!invalid || isActiveGM()) ? `
			<section class="desk-gm">
				<h3 class="desk-heading">${escapeHTML(game.i18n.localize("MAELSTROM.desk.referee"))}</h3>
				<div class="desk-buttons">
					${manageActions(invalid).map(([action, { icon, label }]) => {
						return `<button type="button" class="desk-btn" data-action="manage" data-manage-action="${action}"
							data-tooltip="${escapeHTML(game.i18n.format("MAELSTROM.desk.refereeAction", { action: game.i18n.localize(label) }))}"><i class="fas ${icon}" aria-hidden="true"></i>${escapeHTML(game.i18n.localize(label))}</button>`;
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
		const isToken = (token) => !!this.actor.parent && token.uuid === this.actor.parent.uuid;
		// Changes to a base actor or its items reach its unlinked tokens without a hook of their own.
		const isBase = (actor) => !!actor && !actor.parent && actor.id === this.actor.id;
		const isOwned = (item) => isMine(item?.parent) || isBase(item?.parent);
		const rerender = () => {
			if (!this.rendered) return;
			if (!this.actor.isOwner) return void this.close();
			const title = this.options.window.title = deskTitle(this.actor);
			try {
				this.render({ window: { title } }).catch((error) => console.error("Maelstrom | Combat desk re-render failed", error));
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
			// (v13's dialog replaces the whole object as "==ownership")
			if ((isMine(actor) || isBase(actor)) && (change?.system || change?.name !== undefined
				|| change?.img !== undefined || change?.ownership !== undefined || change?.["==ownership"] !== undefined)) rerender();
		});
		on("updateUser", (user) => {
			if (user.id === game.user.id) rerender();
		});
		// Reassigning or relinking a token replaces its synthetic actor.
		on("updateToken", (token, change) => {
			if (isToken(token) && ("actorId" in change || "actorLink" in change)) this.close();
		});
		on("deleteToken", (token) => {
			if (isToken(token)) this.close();
		});
		on("deleteScene", (scene) => {
			if (this.actor.parent?.parent?.uuid === scene.uuid) this.close();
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
		// No actor means the GM connection changed, which affects every desk.
		on("maelstromWoundStatus", (actor) => {
			if (!actor || isMine(actor)) rerender();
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

	async #run(action, failure) {
		try {
			return await action();
		} catch (error) {
			console.error("Maelstrom | Combat desk action failed", error);
			if (!error?.notified) ui.notifications.error(actionErrorText(error, failure));
		}
	}

	/** Wound changes report their coordinator state instead of a generic error. */
	async #runWound(action) {
		try {
			return await action();
		} catch (error) {
			if (!error?.notified) ui.notifications.warn(woundErrorText(error));
			console.error("Maelstrom | Wound change from the combat desk failed", error);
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
		return this.#run(() => attack(this.actor, item), game.i18n.localize("MAELSTROM.desk.attackFailed"));
	}

	/** @this {CombatDesk} */
	static onWeaponDefence(event, target) {
		if (!this.#canAct()) return;
		const item = this.actor.items.get(target.dataset.itemId);
		if (!item) return;
		return this.#run(() => this.actor.rollAttribute(item.system.attributes.defence, {
			modifiers: [item.system.ds],
			itemName: item.name
		}), game.i18n.localize("MAELSTROM.desk.defenceFailed"));
	}

	/** @this {CombatDesk} */
	static onWeaponDamage(event, target) {
		if (!this.#canAct()) return;
		const item = this.actor.items.get(target.dataset.itemId);
		if (!item) return;
		return this.#run(() => this.actor.rollItemDamage(item.name, item.system.damage), game.i18n.localize("MAELSTROM.desk.damageFailed"));
	}

	/** @this {CombatDesk} */
	static onRollInitiative() {
		if (!this.#canAct()) return;
		return this.#run(() => this.actor.rollActorInitiative(), game.i18n.localize("MAELSTROM.desk.initiativeFailed"));
	}

	/** @this {CombatDesk} */
	static onHealWounds() {
		if (!this.#canAct() || woundStatus(this.actor) !== "ready") return;
		return this.#runWound(() => this.actor.healAllWoundsByOne());
	}

	/** @this {CombatDesk} */
	static async onBleedingDamage() {
		if (!this.#canAct() || woundStatus(this.actor) !== "ready") return;
		if (!await confirmManualBleed()) return;
		return this.#runWound(() => this.actor.sufferBleedingDamage());
	}

	/** @this {CombatDesk} */
	static onManage(event, target) {
		if (!game.user.isGM) return;
		const action = target.dataset.manageAction;
		if (!Object.hasOwn(MANAGE_ACTIONS,action)) return;
		const manage = game.maelstrom?.manage;
		if (typeof manage !== "function") {
			ui.notifications.warn(game.i18n.localize("MAELSTROM.check.combatDesk.unavailable"));
			return;
		}
		return this.#run(() => manage(this.actor, action), game.i18n.format("MAELSTROM.desk.refereeFailed", { action: game.i18n.localize(MANAGE_ACTIONS[action].label) }));
	}
}

/** Coordinator status message for the current wound state. */
function statusKey(status) {
	if (status === "pending") return "MAELSTROM.wounds.journal.pending";
	if (status === "blocked") return "MAELSTROM.wounds.journal.blocked";
	if (["invalidJournal", "unsupportedActor"].includes(status)) return `MAELSTROM.wounds.coordinator.${status}`;
	return "MAELSTROM.wounds.journal.offline";
}

function roundCount(count) {
	return count === 1 ? game.i18n.localize("MAELSTROM.desk.rounds.one")
		: game.i18n.format("MAELSTROM.desk.rounds.other", { count });
}

function textButton(action, icon, text, enabled, tooltip) {
	const tip = escapeHTML(tooltip || text);
	const label = `<i class="fas ${icon}" aria-hidden="true"></i>${escapeHTML(text)}`;
	return `<button type="button" class="desk-btn" data-action="${action}" data-tooltip="${tip}"${enabled ? "" : " disabled"}>${label}</button>`;
}

function iconButton(action, icon, tooltip, itemId) {
	const tip = escapeHTML(tooltip);
	return `<button type="button" class="item-control desk-icon" data-action="${action}" data-item-id="${escapeHTML(itemId)}" data-tooltip="${tip}"><i class="fas ${icon}" aria-hidden="true"></i></button>`;
}
