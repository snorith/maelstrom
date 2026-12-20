import { ATTRIBUTES } from "../data/character-data.mjs";
import { SYSTEM_ID } from "../constants.mjs";
import { CHECK_DRAG_TYPE } from "../ability-rolls.mjs";
import {
	woundStatus, retryWoundOperation, discardWoundRequest, woundCoordinatorControls,
	pendingWoundOperation
} from "../wound-service.mjs";

const { HandlebarsApplicationMixin } = foundry.applications.api;
const { ActorSheetV2 } = foundry.applications.sheets;
const { escapeHTML } = foundry.utils;

/** Render a number as its value, or blank for 0/null (legacy zero-blank display). */
function zeroBlank(value) {
	return Number.isFinite(value) && value !== 0 ? value : "";
}

export class MaelstromCharacterSheet extends HandlebarsApplicationMixin(ActorSheetV2) {
	static DEFAULT_OPTIONS = {
		classes: ["maelstrom", "sheet", "actor"],
		position: { width: 925, height: 1000 },
		window: { resizable: true },
		form: { submitOnChange: true, closeOnSubmit: false },
		actions: {
			rollAttribute: MaelstromCharacterSheet.onRollAttribute,
			rollWeapon: MaelstromCharacterSheet.onRollWeapon,
			rollDamage: MaelstromCharacterSheet.onRollDamage,
			rollInitiative: MaelstromCharacterSheet.onRollInitiative,
			rollAbility: MaelstromCharacterSheet.onRollAbility,
			rollCharacteristic: MaelstromCharacterSheet.onRollCharacteristic,
			combatDesk: MaelstromCharacterSheet.onCombatDesk,
			healWounds: MaelstromCharacterSheet.onHealWounds,
			bleedingDamage: MaelstromCharacterSheet.onBleedingDamage,
			retryWounds: MaelstromCharacterSheet.onRetryWounds,
			resolveWounds: MaelstromCharacterSheet.onResolveWounds,
			createItem: MaelstromCharacterSheet.onCreateItem,
			editItem: MaelstromCharacterSheet.onEditItem,
			deleteItem: MaelstromCharacterSheet.onDeleteItem
		}
	};

	#woundDrafts = new Map();
	#woundStatusHook;
	#woundResultHook;
	#pendingWoundEdit;
	#submittingDrafts = new WeakSet();

	/** The autoRounds setting is registered by the combat tracker; absent or unreadable means off. */
	static #autoRoundsEnabled() {
		try {
			return game.settings.get(SYSTEM_ID, "autoRounds") === true;
		} catch {
			return false;
		}
	}

	static woundField(name = "") {
		if (name === "system.wounds.bloodloss") return { type: "setBleedingCount" };
		const match = /^system\.wounds\.wounds\.(\d+)$/.exec(name);
		return match ? { type: "setWound", slot: Number(match[1]) } : null;
	}

	async _onRender(context, options) {
		await super._onRender(context, options);
		this.#woundStatusHook ??= Hooks.on("maelstromWoundStatus", (actor) => {
			if (!actor || actor.uuid === this.actor.uuid) this.render({ parts: ["attributes"] });
		});
		this.#woundResultHook ??= Hooks.on("maelstromWoundResult", (actor, operation) => {
			const edit = this.#pendingWoundEdit;
			if (actor.uuid !== this.actor.uuid || edit?.operation !== operation) return;
			if (this.#woundDrafts.get(edit.field) === edit.draft) this.#woundDrafts.delete(edit.field);
			this.#pendingWoundEdit = undefined;
		});
		this.#bindCheckDrag();
		for (const input of this.element.querySelectorAll("input[name]")) {
			if (!MaelstromCharacterSheet.woundField(input.name)) continue;
			const baseline = input.value === "" ? null : Number(input.value);
			const draft = this.#woundDrafts.get(input.name);
			if (draft) input.value = draft.value;
			input.oninput = () => {
				const prior = this.#woundDrafts.get(input.name);
				this.#woundDrafts.set(input.name, { expectedValue: prior ? prior.expectedValue : baseline, value: input.value });
			};
			// A restored .value need not produce a native change event on blur.
			// Do not submit the detached input being replaced by a rerender.
			input.onblur = () => {
				if (input.isConnected && this.#woundDrafts.has(input.name) && woundStatus(this.actor) === "ready") {
					return this._onChangeForm({}, { target: input });
				}
			};
			input.disabled = !this.isEditable || woundStatus(this.actor) !== "ready";
		}
	}

	/**
	 * Attribute, characteristic and ability rows drag a payload the hotbar turns
	 * into a UUID-addressed macro. Plain DOM listeners: these rows are not part
	 * of the sheet's item drag/sort wiring.
	 */
	#bindCheckDrag() {
		if (!this.isEditable) return;
		for (const element of this.element.querySelectorAll("[data-drag-kind]")) {
			if (element.dataset.checkDragReady) continue;
			element.dataset.checkDragReady = "true";
			element.draggable = true;
			element.addEventListener("dragstart", (event) => {
				const { dragKind, dragKey } = element.dataset;
				const data = dragKind === "ability"
					? this.actor.items.get(dragKey)?.toDragData()
					: { type: CHECK_DRAG_TYPE, kind: dragKind, uuid: this.actor.uuid, key: dragKey };
				if (!data) return;
				event.stopPropagation();
				event.dataTransfer.setData("text/plain", JSON.stringify(data));
			});
		}
	}

	async _onClose(options) {
		if (this.#woundStatusHook !== undefined) Hooks.off("maelstromWoundStatus", this.#woundStatusHook);
		this.#woundStatusHook = undefined;
		if (this.#woundResultHook !== undefined) Hooks.off("maelstromWoundResult", this.#woundResultHook);
		this.#woundResultHook = undefined;
		return super._onClose(options);
	}

	_processFormData(event, form, formData) {
		const data = super._processFormData(event, form, formData);
		// A name/notes/etc. change must never submit a stale wound snapshot.
		if (data.system?.wounds) {
			delete data.system.wounds.wounds;
			delete data.system.wounds.bloodloss;
		}
		return data;
	}

	_onChangeForm(formConfig, event) {
		const input = event.target;
		const operation = MaelstromCharacterSheet.woundField(input.name);
		if (!operation) return super._onChangeForm(formConfig, event);
		if (!this.isEditable) return;
		const draft = this.#woundDrafts.get(input.name) ?? {
			expectedValue: input.defaultValue === "" ? null : Number(input.defaultValue), value: input.value
		};
		if (this.#submittingDrafts.has(draft)) return;
		this.#woundDrafts.set(input.name, draft);
		if (woundStatus(this.actor) !== "ready") return;
		operation.expectedValue = draft.expectedValue;
		operation.value = input.value === "" ? null : Number(input.value);
		this.#submittingDrafts.add(draft);
		return this.#runWoundAction(() => this.actor.applyWoundOperation(operation), { field: input.name, draft, operation })
			.finally(() => this.#submittingDrafts.delete(draft));
	}

	async #runWoundAction(action, edit) {
		const clearDraft = () => {
			if (edit && this.#woundDrafts.get(edit.field) === edit.draft) this.#woundDrafts.delete(edit.field);
		};
		try {
			if (await action() === false) return;
			clearDraft();
		} catch (error) {
			if (error.code === "conflict") clearDraft();
			if (edit && pendingWoundOperation(this.actor) === edit.operation) this.#pendingWoundEdit = edit;
			const key = error.code === "unavailable" ? "MAELSTROM.wounds.journal.offline" : `MAELSTROM.wounds.coordinator.${error.code ?? "retryableWrite"}`;
			if (!error.notified) ui.notifications.warn(game.i18n.has(key) ? game.i18n.localize(key) : game.i18n.localize("MAELSTROM.wounds.journal.offline"));
		} finally {
			if (this.#pendingWoundEdit?.operation !== pendingWoundOperation(this.actor)) this.#pendingWoundEdit = undefined;
			this.render({ parts: ["attributes"] });
		}
	}

	static PARTS = {
		header: { template: `systems/${SYSTEM_ID}/templates/actor/header.hbs` },
		tabs: { template: "templates/generic/tab-navigation.hbs" },
		// scrollable [""] = the part's root element scrolls (sanctioned idiom)
		attributes: { template: `systems/${SYSTEM_ID}/templates/actor/attributes.hbs`, scrollable: [""] },
		equipment: { template: `systems/${SYSTEM_ID}/templates/actor/equipment.hbs`, scrollable: [""] },
		description: { template: `systems/${SYSTEM_ID}/templates/actor/description.hbs`, scrollable: [""] }
	};

	static TABS = {
		primary: {
			tabs: [
				{ id: "attributes", label: "MAELSTROM.sheet.tabs.attributes" },
				{ id: "equipment", label: "MAELSTROM.sheet.tabs.equip" },
				{ id: "description", label: "MAELSTROM.sheet.tabs.description" }
			],
			initial: "attributes"
		}
	};

	/* -------------------------------------------- */
	/* Context                                       */
	/* -------------------------------------------- */

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const actor = this.actor;
		const system = actor.system;
		const status = woundStatus(actor);

		context.actor = actor;
		context.system = system;
		context.fields = system.schema.fields;
		context.editable = this.isEditable;
		context.notEditable = !this.isEditable;
		context.woundPending = status === "pending";
		context.woundBlocked = status === "blocked";
		context.woundUnavailable = !["ready", "pending", "blocked"].includes(status);
		context.woundStatusMessage = status === "unavailable" ? "MAELSTROM.wounds.journal.offline" : `MAELSTROM.wounds.coordinator.${status}`;
		Object.assign(context, await woundCoordinatorControls(actor));
		context.tabs = this._prepareTabs("primary");

		// Game flavour (1 Domesday / 2 Gothic / 3 Rome): Gothic relabels Favour → Renown
		const flavour = game.settings.get(SYSTEM_ID, "characterSheet");
		context.favourLabel = game.i18n.localize(
			flavour === 2 ? "MAELSTROM.character.renown.label" : "MAELSTROM.character.favour.label"
		);

		context.attributeRows = ATTRIBUTES.map((key) => ({
			key,
			baseName: `system.attributes.${key}`,
			orig: system.attributes[key].orig,
			temp: system.attributes[key].temp,
			used: system.attributes[key].used,
			nameLabel: game.i18n.localize(`MAELSTROM.attribute.name.${key}`),
			detailLabel: game.i18n.localize(`MAELSTROM.attribute.detail.${key}`),
			rollLabel: game.i18n.localize(`MAELSTROM.attribute.roll.${key}`)
		}));

		this.#prepareWounds(context, system, status);
		await this.#prepareItems(context, actor);

		context.characteristicRows = ["characteristic1", "characteristic2", "characteristic3"].map((slot) => ({
			slot,
			name: `system.characteristics.${slot}`,
			value: system.characteristics[slot],
			canRoll: this.isEditable && !!system.characteristics[slot]?.trim()
		}));

		context.careers = ["c1", "c2", "c3", "c4", "c5", "c6"].map((key) => ({
			baseName: `system.events.careers.${key}`,
			...system.events.careers[key]
		}));

		context.armourDisplay = {
			ar: zeroBlank(system.armour.ar),
			penalty: zeroBlank(system.armour.penalty)
		};

		context.enrichedBiography = await foundry.applications.ux.TextEditor.enrichHTML(
			system.biography,
			{ relativeTo: actor, rollData: actor.getRollData(), secrets: actor.isOwner }
		);

		return context;
	}

	/** Attach each tab part's tab descriptor as context.tab. */
	async _preparePartContext(partId, context, options) {
		context = await super._preparePartContext(partId, context, options);
		if (partId in (context.tabs ?? {})) context.tab = context.tabs[partId];
		return context;
	}

	#prepareWounds(context, system, status) {
		const wounds = system.wounds.wounds;
		const last = wounds.length - 1;

		// Slots 0..9 are ordinary wounds; the last slot is bloodloss damage
		context.normalWounds = wounds.slice(0, last).map((value, index) => ({
			name: `system.wounds.wounds.${index}`,
			value: zeroBlank(value),
			tooltip: game.i18n.format("MAELSTROM.wounds.wounds.index", { index })
		}));
		context.bloodlossSlot = {
			name: `system.wounds.wounds.${last}`,
			value: zeroBlank(wounds[last])
		};
		context.bloodlossDisplay = zeroBlank(system.wounds.bloodloss);
		// > 0 (not ≠ 0) to match the action's own guard; also gated on editability
		// so observers see disabled icons instead of no-op controls
		context.canBleed =
			this.isEditable && status === "ready" && Number.isFinite(system.wounds.bloodloss) && system.wounds.bloodloss > 0;
		context.canHeal = this.isEditable && status === "ready" && system.hp.wounds > 0;
		context.isUnconscious = system.isUnconscious;
		context.isDead = system.isDead;
	}

	async #prepareItems(context, actor) {
		const visibleItems = actor.items.filter((item) => ["ability", "weapon"].includes(item.type));
		const notes = new Map(await Promise.all(visibleItems.map(async (item) => [
			item.id,
			await foundry.applications.ux.TextEditor.enrichHTML(item.system.notes ?? "", {
				relativeTo: item, rollData: actor.getRollData(), secrets: item.isOwner
			})
		])));
		const abilities = actor.items
			.filter((i) => i.type === "ability")
			.sort((a, b) => a.name.localeCompare(b.name));
		const weapons = actor.items
			.filter((i) => i.type === "weapon")
			.sort((a, b) => a.sort - b.sort);

		context.abilities = abilities.map((item) => ({
			id: item.id,
			name: item.name,
			img: item.img,
			rank: item.system.rank,
			benefit: item.system.benefit,
			hasNotes: !!item.system.notes?.trim(),
			canRoll: this.isEditable && item.system.check.mode !== "none",
			tooltip: this.#itemTooltip(item, [
				["MAELSTROM.abilities.column.rank.title", item.system.rank],
				["MAELSTROM.abilities.column.benefit.title", item.system.benefit]
			], notes.get(item.id))
		}));

		context.weapons = weapons.map((item) => ({
			id: item.id,
			name: item.name,
			img: item.img,
			as: zeroBlank(item.system.as),
			ds: zeroBlank(item.system.ds),
			damage: item.system.damage,
			range: item.system.range,
			attackAttribute: item.system.attributes.attack,
			defenceAttribute: item.system.attributes.defence,
			canRollDamage: !!item.system.damage?.trim(),
			hasNotes: !!item.system.notes?.trim(),
			tooltip: this.#itemTooltip(item, [
				["MAELSTROM.weapons.column.as.title", item.system.as],
				["MAELSTROM.weapons.column.ds.title", item.system.ds],
				["MAELSTROM.weapons.column.damage.title", item.system.damage],
				["MAELSTROM.weapons.column.range.title", item.system.range]
			], notes.get(item.id))
		}));
	}

	/** Rich hover card with ownership-filtered, enriched notes. */
	#itemTooltip(item, rows, enrichedNotes) {
		const rowsHtml = rows
			.map(
				([labelKey, value]) =>
					`<tr><td>${escapeHTML(game.i18n.localize(labelKey))}</td><td>${escapeHTML(String(value ?? ""))}</td></tr>`
			)
			.join("");
		const notes = enrichedNotes?.trim() ? `<hr>${enrichedNotes}` : "";
		return `<div class="maelstrom-item-tooltip">
			<img src="${escapeHTML(item.img)}" alt="${escapeHTML(item.name)}" height="50">
			<h1>${escapeHTML(item.name)}</h1>
			<table><tbody>${rowsHtml}</tbody></table>
			${notes}
		</div>`;
	}

	/* -------------------------------------------- */
	/* Actions                                       */
	/* -------------------------------------------- */

	// Roll actions are owner-gated like everything else: the legacy sheet
	// attached NO listeners for non-editable viewers, and rolls post to chat
	// speaking AS the character — observers must not roll on its behalf.
	// (Review round 3, devin — overturns the round-2 assumption.)

	/** @this {MaelstromCharacterSheet} */
	static onRollAttribute(event, target) {
		if (!this.isEditable) return;
		return this.actor.rollAttribute(target.dataset.attribute, { quick: event.shiftKey });
	}

	/** @this {MaelstromCharacterSheet} */
	static onRollWeapon(event, target) {
		if (!this.isEditable) return;
		const modifier = Number(target.dataset.modifier);
		return this.actor.rollAttribute(target.dataset.attribute, {
			modifiers: Number.isFinite(modifier) ? [modifier] : [],
			itemName: target.dataset.name,
			quick: event.shiftKey
		});
	}

	/** @this {MaelstromCharacterSheet} */
	static onRollAbility(event, target) {
		if (!this.isEditable) return;
		return this.actor.rollAbility(target.closest("[data-item-id]")?.dataset.itemId, { quick: event.shiftKey });
	}

	/** @this {MaelstromCharacterSheet} */
	static onRollCharacteristic(event, target) {
		if (!this.isEditable) return;
		return this.actor.rollCharacteristic(target.dataset.slot, { quick: event.shiftKey });
	}

	/** @this {MaelstromCharacterSheet} */
	static onCombatDesk() {
		const open = game.maelstrom?.openCombat;
		if (typeof open !== "function") {
			ui.notifications.warn(game.i18n.localize("MAELSTROM.check.combatDesk.unavailable"));
			return;
		}
		return open.call(game.maelstrom, this.actor);
	}

	/** @this {MaelstromCharacterSheet} */
	static onRollDamage(event, target) {
		if (!this.isEditable) return;
		return this.actor.rollItemDamage(target.dataset.name, target.dataset.damage);
	}

	/** @this {MaelstromCharacterSheet} */
	static onRollInitiative() {
		if (!this.isEditable) return;
		return this.actor.rollActorInitiative();
	}

	/** @this {MaelstromCharacterSheet} */
	static onHealWounds() {
		if (!this.isEditable) return;
		return this.#runWoundAction(() => this.actor.healAllWoundsByOne());
	}

	/** @this {MaelstromCharacterSheet} */
	static async onBleedingDamage() {
		if (!this.isEditable) return;
		if (MaelstromCharacterSheet.#autoRoundsEnabled()) {
			const proceed = await foundry.applications.api.DialogV2.confirm({
				window: { title: game.i18n.localize("MAELSTROM.check.bleed.warning.title") },
				content: `<p>${escapeHTML(game.i18n.localize("MAELSTROM.check.bleed.warning.content"))}</p>`,
				rejectClose: false
			});
			if (!proceed) return;
		}
		return this.#runWoundAction(() => this.actor.sufferBleedingDamage());
	}

	static onRetryWounds() {
		if (!this.isEditable) return;
		return this.#runWoundAction(() => retryWoundOperation(this.actor), this.#pendingWoundEdit);
	}

	static onResolveWounds() {
		if (!this.isEditable) return;
		return this.#runWoundAction(() => discardWoundRequest(this.actor), this.#pendingWoundEdit);
	}

	/** @this {MaelstromCharacterSheet} */
	static async onCreateItem(event, target) {
		if (!this.isEditable) return;
		const type = target.dataset.type;
		const capitalized = type.charAt(0).toUpperCase() + type.slice(1);
		const name = game.i18n.localize(`MAELSTROM.item.${type}.new${capitalized}`);
		return this.actor.createEmbeddedDocuments("Item", [{ name, type }]);
	}

	/** @this {MaelstromCharacterSheet} */
	static onEditItem(event, target) {
		const item = this.actor.items.get(target.closest("[data-item-id]")?.dataset.itemId);
		item?.sheet.render(true);
	}

	/** @this {MaelstromCharacterSheet} */
	static async onDeleteItem(event, target) {
		if (!this.isEditable) return;
		const item = this.actor.items.get(target.closest("[data-item-id]")?.dataset.itemId);
		if (!item) return;
		const confirmed = await foundry.applications.api.DialogV2.confirm({
			window: { title: game.i18n.localize("MAELSTROM.item.delete.title") },
			content: `<p>${game.i18n.format("MAELSTROM.item.delete.content", {
				name: foundry.utils.escapeHTML(item.name)
			})}</p>`
		});
		if (confirmed) await item.delete();
	}
}
