import { escapeHTML, zeroBlank } from "../display.mjs";
import { edition } from "../settings.mjs";
import { canHeal } from "../encounter.mjs";
import { confirmManualBleed } from "./recovery.mjs";
import { ATTRIBUTES } from "../data/character-data.mjs";
import { SYSTEM_ID } from "../constants.mjs";
import { CHECK_DRAG_TYPE } from "../ability-rolls.mjs";
import {
	woundStatus, retryWoundOperation, discardWoundRequest, woundCoordinatorControls,
	pendingWoundOperation, woundErrorText, untilDisconnect
} from "../wound-service.mjs";

const { HandlebarsApplicationMixin } = foundry.applications.api;
const { ActorSheetV2 } = foundry.applications.sheets;

/** The number an input was rendered with, whatever has been typed since. */
const storedNumber = (input) => input.defaultValue === "" ? null : Number(input.defaultValue);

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
	/** Other fields typed into but not yet submitted. */
	#unsaved = new Set();
	/** Our own change events, with the one field each may submit. */
	#fieldEvents = new WeakMap();
	/**
	 * The biography saves on its own, never with the form. `drawn` is the stored
	 * text the editor was given, and `opened` is the editor's own version of it.
	 * `unsent` marks text whose save failed: it stays in the editor. `before` is
	 * someone else's text kept above this user's. Drawing the editor again starts
	 * a new record.
	 */
	#biography = {};
	#preparedBiography;
	/** Outlives the record: a sheet can be closed and opened again before a save finishes. */
	#lastBiographySave;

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
			// A partial redraw can leave this input in place with the user's own text in it.
			const baseline = storedNumber(input);
			const draft = this.#woundDrafts.get(input.name);
			// The browser reports unreadable text as blank, so it cannot be restored.
			if (draft?.invalid) this.#woundDrafts.delete(input.name);
			else if (draft) input.value = draft.value;
			input.oninput = () => {
				const prior = this.#woundDrafts.get(input.name);
				this.#woundDrafts.set(input.name, { expectedValue: prior ? prior.expectedValue : baseline,
					value: input.value, invalid: !!input.validity?.badInput });
			};
			// A restored .value need not produce a native change event on blur.
			// Do not submit the detached input being replaced by a rerender.
			input.onblur = () => {
				if (input.isConnected && this.#woundDrafts.get(input.name)?.invalid === false && woundStatus(this.actor) === "ready") {
					return this._onChangeForm({}, { target: input });
				}
			};
			input.disabled = !this.isEditable || woundStatus(this.actor) !== "ready";
			if (draft?.deferred && !input.disabled) {
				draft.deferred = false;
				if (input !== input.ownerDocument.activeElement) void this._onChangeForm({}, { target: input });
			}
		}
		if (this.document?.limited) {
			for (const part of this.element.querySelectorAll("[data-application-part]")) {
				if (part.dataset.applicationPart !== "header") part.remove();
			}
		}
		this.#submitUnfocused();
	}

	/* -------------------------------------------- */
	/* Visibility and unsaved text                   */
	/* -------------------------------------------- */

	/** Core leaves an open sheet on screen when its viewer loses all access. */
	_canRender(options) {
		if (this.rendered && !this.isVisible) {
			void this.close();
			return false;
		}
		return super._canRender(options);
	}

	/** Limited viewers get the portrait and name. Core still sends them the actor's data. */
	_configureRenderParts(options) {
		const parts = super._configureRenderParts(options);
		return this.document.limited ? { header: parts.header } : parts;
	}

	_configureRenderOptions(options) {
		if (this.document.limited) options.parts = ["header"];
		super._configureRenderOptions(options);
	}

	/**
	 * Redrawing the biography would close an editor that is in use, or show the old
	 * text while a save is on its way. Checked last: it can open during a render.
	 */
	_replaceHTML(result, content, options) {
		const editor = this.isEditable && content.querySelector("prose-mirror");
		if (editor && (editor.hasAttribute("open") || this.#biography.saving || this.#biography.unsent)) delete result.description;
		if (result.description) this.#biography = { drawn: this.#preparedBiography };
		return super._replaceHTML(result, content, options);
	}

	async _onFirstRender(context, options) {
		await super._onFirstRender(context, options);
		this.element.addEventListener("input", ({ target }) => {
			if (!MaelstromCharacterSheet.#isTextField(target)) return;
			// Text typed back to the stored value must not later overwrite someone else's edit.
			if (target.value === target.defaultValue && !target.validity?.badInput) this.#unsaved.delete(target.name);
			else this.#unsaved.add(target.name);
		});
		// A restored value need not produce a native change event when focus leaves.
		this.element.addEventListener("focusout", ({ target }) => this.#submitField(target));
		// Editor events. Core's open event does not bubble.
		this.element.addEventListener("open", ({ target }) => {
			const { unsent } = this.#biography;
			if (target.matches?.("prose-mirror")) this.#biography.opened = unsent ? undefined : target.value;
		}, { capture: true });
		// Draw the biography that was skipped while it was open.
		this.element.addEventListener("close", ({ target }) => {
			if (!target.matches?.("prose-mirror")) return;
			// Core reports no change when text whose save failed is saved again as it was.
			if (this.#biography.unsent && !this.#biography.saving) this.#saveBiography(target.value);
			Promise.resolve(this.#biography.saving)
				.then(() => this.render({ parts: ["description"] }), () => {});
		});
	}

	#saveBiography(text) {
		const biography = this.#biography;
		// The editor rewrites older HTML, which alone is not an edit.
		if (!this.isEditable || text === biography.opened) return;
		const earlier = this.#lastBiographySave;
		const save = async () => {
			await earlier?.catch(() => {});
			let stored = this.actor.system.biography;
			if (stored !== biography.drawn && stored !== text) {
				const replace = await this.#replaceBiography();
				stored = this.actor.system.biography;
				biography.before = replace ? "" : `${stored}<hr>`;
			}
			const saved = (biography.before ?? "") + text;
			await untilDisconnect(() => this.actor.update({ system: { biography: saved } }));
			// Core also returns normally when a hook refuses the update.
			if (saved !== stored && this.actor.system.biography === stored) throw new Error("The update was refused.");
			biography.unsent = false;
			// An editor opened again meanwhile holds this text, so it is not someone else's change.
			biography.drawn = this.actor.system.biography;
		};
		const saving = save().finally(() => {
			if (biography.saving === saving) biography.saving = null;
		});
		this.#lastBiographySave = biography.saving = saving;
		saving.catch((error) => {
			// A later save from the same editor holds newer text and reports its own result.
			if (biography.saving) return;
			biography.unsent = true;
			// An editor opened again before the failure holds this text, which must still count as an edit.
			biography.opened = undefined;
			// The editor that held the text is gone once the sheet has closed.
			const kept = this.rendered && this.#biography === biography;
			console.error("Maelstrom | Could not save the biography", error, ...(kept ? [] : [text]));
			ui.notifications.error(game.i18n.localize(`MAELSTROM.sheet.biography.${kept ? "failed" : "failedClosed"}`), { permanent: !kept });
		});
	}

	/** The stored biography changed while this user was editing it. Closing the dialog keeps both. */
	async #replaceBiography() {
		return await foundry.applications.api.DialogV2.wait({
			window: { title: game.i18n.localize("MAELSTROM.sheet.biography.conflict") },
			content: `<p>${escapeHTML(game.i18n.localize("MAELSTROM.sheet.biography.conflictDetail"))}</p>`,
			buttons: [
				{ action: "both", label: game.i18n.localize("MAELSTROM.sheet.biography.keepBoth"), default: true },
				{ action: "mine", label: game.i18n.localize("MAELSTROM.sheet.biography.useMine") }
			],
			rejectClose: false
		}) === "mine";
	}

	/** Wound numbers keep their own drafts. */
	static #isTextField(field) {
		return !!field?.name && ["INPUT", "TEXTAREA"].includes(field.tagName)
			&& !["checkbox", "radio"].includes(field.type) && !field.closest("prose-mirror")
			&& !MaelstromCharacterSheet.woundField(field.name);
	}

	#submitField(field) {
		if (!field?.isConnected || !this.#unsaved.has(field.name)) return;
		const event = new Event("change", { bubbles: true });
		this.#fieldEvents.set(event, field.name);
		field.dispatchEvent(event);
	}

	/** A change made during a redraw is ignored by core; send it once the sheet is ready. */
	#submitUnfocused() {
		for (const name of this.#unsaved) {
			const field = this.element.querySelector(`[name="${CSS.escape(name)}"]`);
			if (field && field !== field.ownerDocument.activeElement) this.#submitField(field);
		}
	}

	_preSyncPartState(partId, newElement, priorElement, state) {
		super._preSyncPartState(partId, newElement, priorElement, state);
		state.unsaved = [];
		// Without edit permission restored text could never be saved.
		if (!this.isEditable) this.#unsaved.clear();
		for (const field of priorElement.querySelectorAll("input[name], textarea[name]")) {
			if (this.#unsaved.has(field.name) && !field.validity?.badInput) state.unsaved.push([field.name, field.value]);
			// Number inputs throw when their selection is set.
			if (field === field.ownerDocument.activeElement && (field.tagName === "TEXTAREA" || field.type === "text")) {
				state.selection = [field.name, field.selectionStart, field.selectionEnd, field.selectionDirection];
			}
		}
	}

	_syncPartState(partId, newElement, priorElement, state) {
		super._syncPartState(partId, newElement, priorElement, state);
		const find = (name) => newElement.querySelector(`[name="${CSS.escape(name)}"]`);
		for (const [name, value] of state.unsaved) {
			const field = find(name);
			if (field) field.value = value;
		}
		if (state.selection) {
			const [name, ...selection] = state.selection;
			find(name)?.setSelectionRange(...selection);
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
		this.#unsaved.clear();
		if (this.#woundStatusHook !== undefined) Hooks.off("maelstromWoundStatus", this.#woundStatusHook);
		this.#woundStatusHook = undefined;
		if (this.#woundResultHook !== undefined) Hooks.off("maelstromWoundResult", this.#woundResultHook);
		this.#woundResultHook = undefined;
		return super._onClose(options);
	}

	_processFormData(event, form, formData) {
		// The rest of the form can be older than the actor when text is sent after a redraw.
		const only = this.#fieldEvents.get(event);
		if (only) return foundry.utils.expandObject({ [only]: formData.object[only] });
		const data = super._processFormData(event, form, formData);
		// A name/notes/etc. change must never submit a stale wound snapshot.
		if (data.system?.wounds) {
			delete data.system.wounds.wounds;
			delete data.system.wounds.bloodloss;
		}
		// An open editor is not redrawn, so its text may be older than the actor's.
		delete data.system?.biography;
		return data;
	}

	_onChangeForm(formConfig, event) {
		const input = event.target;
		if (input.name === "system.biography") return this.#saveBiography(input.value);
		const { RENDERING, RENDERED, CLOSING } = foundry.applications.api.ApplicationV2.RENDER_STATES;
		const operation = MaelstromCharacterSheet.woundField(input.name);
		if (!operation) {
			// Core submits only in these states; otherwise the text is still unsaved.
			if ([RENDERED, CLOSING].includes(this.state)) this.#unsaved.delete(input.name);
			return super._onChangeForm(formConfig, event);
		}
		if (!this.isEditable) return;
		if (input.validity?.badInput) {
			ui.notifications.warn(woundErrorText({ code: "invalidOperation" }));
			return;
		}
		const draft = this.#woundDrafts.get(input.name) ?? {
			expectedValue: storedNumber(input), value: input.value, invalid: false
		};
		if (this.#submittingDrafts.has(draft)) return;
		this.#woundDrafts.set(input.name, draft);
		// Replacing a focused input makes the browser report a change that may be half typed.
		if (this.state === RENDERING) {
			draft.deferred = true;
			return;
		}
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
			if (!error.notified) ui.notifications.warn(woundErrorText(error));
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
		this.#preparedBiography = system.biography;

		context.actor = actor;
		context.system = system;
		context.fields = system.schema.fields;
		context.editable = this.isEditable;
		context.notEditable = !this.isEditable;
		context.limited = !!this.document?.limited;
		context.canOpenDesk = actor.isOwner;
		context.woundPending = status === "pending";
		context.woundBlocked = status === "blocked";
		context.woundUnavailable = !["ready", "pending", "blocked"].includes(status);
		context.woundStatusMessage = status === "unavailable" ? "MAELSTROM.wounds.journal.offline" : `MAELSTROM.wounds.coordinator.${status}`;
		Object.assign(context, await woundCoordinatorControls(actor));
		context.tabs = this._prepareTabs("primary");

		// Game flavour (1 Domesday / 2 Gothic / 3 Rome): Gothic relabels Favour → Renown
		const flavour = edition();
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
		context.canHeal = this.isEditable && status === "ready"
			&& canHeal({ wounds, encounter: system.encounter });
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
			canRollDamage: this.isEditable && !!item.system.damage?.trim(),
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
					`<tr><td>${escapeHTML(game.i18n.localize(labelKey))}</td><td>${escapeHTML(value)}</td></tr>`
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
		if (!await confirmManualBleed()) return;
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
				name: escapeHTML(item.name)
			})}</p>`
		});
		if (confirmed) await item.delete();
	}
}
