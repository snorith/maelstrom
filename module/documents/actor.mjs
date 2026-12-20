import { ATTRIBUTES, PHYSICAL_ATTRIBUTES } from "../data/character-data.mjs";
import { rollOutcome } from "../rolls.mjs";
import { conditionModifier } from "../combat-rules.mjs";
import {
	normalizeTerms, stackNamedTerms, renderTermsHTML, rankBonus, defaultRollMode, normalizeRollMode,
	messageModeOption, rememberCharacteristicAttribute, recallCharacteristicAttribute
} from "../ability-rolls.mjs";
import { getRollModifiers } from "../apps/modifiers-dialog.mjs";
import { INITIATIVE_FORMULA, SYSTEM_ID } from "../constants.mjs";

const { escapeHTML } = foundry.utils;

// Foundry only enforces blind fulfilment in toMessage for unevaluated rolls.
function evaluateRoll(roll, mode) {
	return roll.evaluate({ allowInteractive: mode !== "blind" && mode !== "blindroll" });
}

function mergeIndexedWounds(data, current) {
	if (!Array.isArray(current)) return data;
	// Detect every nested/dotted spelling without cloning unrelated updates.
	const hasPath = (object, prefix = "") => object && typeof object === "object" && !Array.isArray(object)
		&& Object.entries(object).some(([key, value]) => {
			const path = prefix ? `${prefix}.${key}` : key;
			return path === "system.wounds.wounds" || path.startsWith("system.wounds.wounds.")
				|| ("system.wounds.wounds".startsWith(`${path}.`) && hasPath(value, path));
		});
	if (!hasPath(data)) return data;
	data = foundry.utils.expandObject(foundry.utils.deepClone(data));
	const partial = data.system?.wounds?.wounds;
	if (partial && Object.getPrototypeOf(partial) === Object.prototype) {
		const merged = [...current];
		for (const [key, value] of Object.entries(partial)) {
			if (/^(?:[0-9]|10)$/.test(key)) merged[Number(key)] = value;
		}
		data.system.wounds.wounds = merged;
	}
	return data;
}

export class MaelstromActor extends Actor {
	/** Existing journal history cannot be replaced by an older JSON snapshot. */
	async importFromJSON(json) {
		if (this.items?.some((item) => item.getFlag?.("maelstrom", "woundJournal"))) {
			ui.notifications.error(game.i18n.localize("MAELSTROM.wounds.journal.importBlocked"));
			return null;
		}
		return super.importFromJSON(json);
	}

	/** v13 migrates update data even before cleaning; preserve raw instance edits. */
	async update(data = {}, operation = {}) {
		return super.update(mergeIndexedWounds(data, this._source?.system?.wounds?.wounds), operation);
	}

	/** Merge indexed wound edits before v14 invokes the system migration. */
	static cleanData(data = {}, options = {}, state = {}) {
		const source = state.source ?? state.model?._source ?? options.source;
		const current = source?.system?.wounds?.wounds;
		if (options.partial) data = mergeIndexedWounds(data, current);
		return super.cleanData(data, options, state);
	}

	/**
	 * Foundry ArrayField deltas REPLACE the stored array, so a partial update
	 * like `actor.update({"system.wounds.wounds.3": 5})` from a macro would
	 * zero-fill the other slots. Merge partial wound objects onto the current
	 * array before the replacement happens. Full-form submits (all 11 keys)
	 * and full-array writes pass through unchanged.
	 * Compatibility fallback for cores which still pass objects here. On v14
	 * cleaning precedes this hook; cleanData above handles that path instead.
	 */
	async _preUpdate(changes, options, user) {
		if ((changes.system?.wounds?.wounds !== undefined || changes.system?.wounds?.bloodloss !== undefined)
			&& this.items?.some((item) => item.getFlag?.("maelstrom", "woundJournal"))) {
			throw new Error("Journal-backed wounds must be changed through actor.applyWoundOperation().");
		}
		const partial = changes?.system?.wounds?.wounds;
		if (partial && typeof partial === "object" && !Array.isArray(partial)) {
			const current = this.system?.wounds?.wounds ?? [];
			const merged = [...current];
			for (const [key, value] of Object.entries(partial)) {
				const idx = Number(key);
				if (Number.isInteger(idx) && idx >= 0 && idx < merged.length) merged[idx] = value;
			}
			changes.system.wounds.wounds = merged;
		}
		return super._preUpdate(changes, options, user);
	}

	/**
	 * Roll a 1d100 saving throw against an attribute (SPEC §1.3).
	 *
	 * @param {string} attributeName - key into system.attributes
	 * @param {object} [options]
	 * @param {Array<number|{label: string, value: number}>} [options.modifiers] - extra modifiers (e.g. weapon AS/DS)
	 * @param {string} [options.itemName] - names the roll after an item (weapon)
	 * @param {boolean} [options.quick] - skip the dialog: no situational modifier, default visibility
	 * @param {string} [options.rollMode] - visibility override for quick rolls
	 */
	async rollAttribute(attributeName, { modifiers = [], itemName = "", quick = false, rollMode } = {}) {
		const item = itemName?.trim() ?? "";
		const attributeLabel = (key) => game.i18n.localize("MAELSTROM.attribute.detail." + key);
		return this.#rollTarget({
			attributeName,
			extra: normalizeTerms(modifiers, item || game.i18n.localize("MAELSTROM.check.term.modifier")),
			title: (key) => item
				? game.i18n.format("MAELSTROM.roll.outcome.attribute.with.item", { attribute: attributeLabel(key), item })
				: game.i18n.format("MAELSTROM.roll.outcome.attribute.without.item", { attribute: attributeLabel(key) }),
			quick, rollMode, kind: "attribute"
		});
	}

	/** Owner-gated attribute check for macros and the hotbar. */
	async rollCheck(attributeName, { quick = false } = {}) {
		if (!this.#requireOwner()) return;
		return this.rollAttribute(attributeName, { quick });
	}

	/**
	 * Roll an ability: its attribute plus a per-rank bonus and fixed modifier,
	 * or its custom formula. Abilities with no roll configured do nothing.
	 *
	 * @param {Item|string} itemOrId
	 * @param {object} [options]
	 * @param {boolean} [options.quick] - skip the dialog
	 */
	async rollAbility(itemOrId, { quick = false } = {}) {
		if (this.type !== "character" || !this.#requireOwner()) return;
		const item = typeof itemOrId === "string" ? this.items.get(itemOrId) : itemOrId;
		if (item?.type !== "ability" || item.parent !== this) {
			ui.notifications.warn(game.i18n.localize("MAELSTROM.check.ability.missing"));
			return;
		}
		const check = item.system.check;
		const name = item.name;
		if (check.mode === "formula") {
			return this.#rollFormula({ title: name, formula: check.formula, quick, kind: "ability" });
		}
		if (check.mode !== "attribute" || !check.attribute) {
			ui.notifications.warn(game.i18n.format("MAELSTROM.check.ability.notRollable", { name }));
			return;
		}
		const { rank, perRank, bonus } = rankBonus(item.system.rank, check.rankBonus);
		const extra = normalizeTerms([
			{ label: game.i18n.format("MAELSTROM.check.term.rank", { rank, perRank }), value: bonus },
			{ label: game.i18n.format("MAELSTROM.check.term.ability", { name }), value: check.modifier }
		]);
		return this.#rollTarget({
			attributeName: check.attribute, extra, quick, kind: "ability",
			title: (key) => game.i18n.format("MAELSTROM.check.title", {
				name, attribute: game.i18n.localize("MAELSTROM.attribute.detail." + key)
			})
		});
	}

	/**
	 * Roll one of the three free-text characteristics against an attribute chosen
	 * per check. A quick roll reuses the attribute last chosen for that
	 * characteristic and opens the dialog when there is none yet.
	 *
	 * @param {string} slot - "characteristic1" … "characteristic3"
	 */
	async rollCharacteristic(slot, { quick = false, attribute } = {}) {
		if (this.type !== "character" || !this.#requireOwner()) return;
		const name = /^characteristic[1-3]$/.test(slot) ? this.system.characteristics[slot]?.trim() : "";
		if (!name) {
			ui.notifications.warn(game.i18n.localize("MAELSTROM.check.characteristic.missing"));
			return;
		}
		const remembered = attribute ?? recallCharacteristicAttribute(this.uuid, slot);
		const valid = ATTRIBUTES.includes(remembered);
		return this.#rollTarget({
			attributeName: valid ? remembered : "will",
			attributeChoices: Object.fromEntries(
				ATTRIBUTES.map((key) => [key, game.i18n.localize("MAELSTROM.attribute.detail." + key)])
			),
			quick: quick && valid, kind: "characteristic",
			title: (key) => game.i18n.format("MAELSTROM.check.title", {
				name, attribute: game.i18n.localize("MAELSTROM.attribute.detail." + key)
			}),
			onAttribute: (key) => rememberCharacteristicAttribute(this.uuid, slot, key)
		});
	}

	#requireOwner() {
		if (this.isOwner) return true;
		ui.notifications.warn(game.i18n.localize("MAELSTROM.check.notOwner"));
		return false;
	}

	/** Named terms for an attribute roll, before any situational modifier. */
	#describeTarget(attributeName, extra = []) {
		const base = {
			label: game.i18n.localize("MAELSTROM.attribute.name." + attributeName),
			value: this.system.attributes[attributeName].current
		};
		const modifiers = [];
		// Armour penalty applies to physical attribute rolls only
		if (PHYSICAL_ATTRIBUTES.includes(attributeName)) {
			modifiers.push({ label: game.i18n.localize("MAELSTROM.check.term.armour"), value: this.system.armour.penalty });
		}
		modifiers.push({
			label: game.i18n.localize("MAELSTROM.check.term.conditions"),
			value: conditionModifier(this.system.encounter, attributeName, game.settings.get(SYSTEM_ID, "characterSheet"))
		});
		return { base, modifiers: normalizeTerms([...modifiers, ...extra]) };
	}

	async #rollTarget({ attributeName, extra = [], title, quick = false, rollMode, kind, attributeChoices, onAttribute }) {
		if (this.type !== "character") return;
		if (!this.system.attributes[attributeName]) {
			console.error("Maelstrom | Unknown attribute \"" + attributeName + "\"");
			return;
		}

		let mode = rollMode ? normalizeRollMode(rollMode) : defaultRollMode();
		let situation = null;
		let attribute = attributeName;
		if (!quick) {
			const dialog = await getRollModifiers(0, {
				title: title(attributeName),
				describe: (key) => this.#describeTarget(ATTRIBUTES.includes(key) ? key : attributeName, extra),
				attributeChoices, attribute: attributeName, rollMode: mode
			});
			if (dialog.cancelled) return;
			mode = dialog.rollMode;
			if (ATTRIBUTES.includes(dialog.attribute)) attribute = dialog.attribute;
			situation = { label: dialog.preset || game.i18n.localize("MAELSTROM.check.term.situation"), value: dialog.modifier };
		}
		onAttribute?.(attribute);

		const { base, modifiers } = this.#describeTarget(attribute, extra);
		const stacked = stackNamedTerms(base, situation ? [...modifiers, situation] : modifiers);
		const roll = await evaluateRoll(new Roll("1d100"), mode);
		const outcome = rollOutcome(roll.total, stacked.total);
		const outcomeText = game.i18n.localize("MAELSTROM.roll.outcome." + outcome);
		const floor = stacked.raw < 0
			? "<p>" + escapeHTML(game.i18n.format("MAELSTROM.check.preview.floor", { raw: stacked.raw })) + "</p>" : "";

		const flavor = "<h3>" + escapeHTML(title(attribute)) + "</h3>"
			+ renderTermsHTML(stacked) + floor
			+ "<p>" + escapeHTML(game.i18n.format("MAELSTROM.roll.outcome.attribute.value.modified", { value: stacked.total })) + "</p>"
			+ '<h3 class="maelstrom-roll-outcome maelstrom-roll-outcome-' + outcome + '">' + escapeHTML(outcomeText) + "</h3>";

		await roll.toMessage(
			{
				speaker: ChatMessage.getSpeaker({ actor: this }),
				flavor,
				flags: { [SYSTEM_ID]: { standalone: {
					kind, attribute, target: stacked.total, roll: roll.total, outcome,
					terms: stacked.terms, actor: this.uuid
				} } }
			},
			messageModeOption(mode)
		);
	}

	async #rollFormula({ title, formula, quick, kind }) {
		formula = formula?.trim() ?? "";
		if (!formula) {
			ui.notifications.warn(game.i18n.format("MAELSTROM.check.formula.missing", { name: title }));
			return;
		}
		let mode = defaultRollMode();
		if (!quick) {
			const dialog = await getRollModifiers(0, { title, formula: true, rollMode: mode });
			if (dialog.cancelled) return;
			mode = dialog.rollMode;
		}
		try {
			const roll = await evaluateRoll(new Roll(formula, this.getRollData()), mode);
			if (!Number.isFinite(roll.total)) throw new Error("Non-numeric result");
			await roll.toMessage(
				{
					speaker: ChatMessage.getSpeaker({ actor: this }),
					flavor: "<h3>" + escapeHTML(title) + "</h3>",
					flags: { [SYSTEM_ID]: { standalone: { kind, formula, roll: roll.total, actor: this.uuid } } }
				},
				messageModeOption(mode)
			);
		} catch (err) {
			ui.notifications.error(game.i18n.format("MAELSTROM.check.formula.invalid", { formula }));
		}
	}

	/**
	 * Roll a weapon's damage formula (SPEC §1.4). Invalid formulas produce a chat
	 * error card instead of throwing.
	 */
	async rollItemDamage(name, damage = "") {
		name = name?.trim() ?? "";
		damage = damage?.trim() ?? "";

		const mode = defaultRollMode();
		const title = game.i18n.format("MAELSTROM.roll.item.with.damage", { item: name });
		const flavor = `<h3>${escapeHTML(title)}</h3>`;

		try {
			const roll = await evaluateRoll(new Roll(damage), mode);
			await roll.toMessage(
				{
					speaker: ChatMessage.getSpeaker({ actor: this }),
					flavor
				},
				messageModeOption(mode)
			);
		} catch (err) {
			const errorMsg = game.i18n.format("MAELSTROM.roll.item.damage.invalid", { formula: damage });
			await ChatMessage.create({
				author: game.user?.id,
				speaker: ChatMessage.getSpeaker({ actor: this }),
				content: `${flavor}<span class="maelstrom-roll-error">${escapeHTML(errorMsg)}</span>`
			}, messageModeOption(mode));
		}
	}

	/** Standalone initiative roll from the sheet (SPEC §1.5). */
	async rollActorInitiative() {
		const mode = defaultRollMode();
		try {
			const roll = await evaluateRoll(new Roll(INITIATIVE_FORMULA, this.getRollData()), mode);
			await roll.toMessage(
				{
					speaker: ChatMessage.getSpeaker({ actor: this }),
					flavor: escapeHTML(game.i18n.localize("MAELSTROM.initiative.roll.message.flavour"))
				},
				messageModeOption(mode)
			);
		} catch (err) {
			console.error("Maelstrom | Initiative roll failed", err);
		}
	}

	/**
	 * Heal every open wound by 1 (SPEC §1.6). Unlike the legacy sheet this
	 * persists via update instead of mutating in-memory data.
	 */
	async healAllWoundsByOne() {
		return this.applyWoundOperation({ type: "healAll" });
	}

	/**
	 * Suffer one round of bleeding: add the bleeding-wound count to the bloodloss
	 * damage slot (last slot) (SPEC §1.6). Persists via update.
	 */
	async sufferBleedingDamage() {
		return this.applyWoundOperation({ type: "applyBleeding" });
	}

	/** Public macro API. GM clients append immutable authoritative revisions. */
	async applyWoundOperation(operation) {
		return this.#queueWoundOperation(() => game.maelstrom.wounds.submit(this, operation));
	}

	// Preserve invocation order locally; the GM queue serializes all clients.
	#woundOperations = Promise.resolve();

	#queueWoundOperation(operation) {
		const result = this.#woundOperations.then(operation);
		this.#woundOperations = result.catch(() => {});
		return result;
	}
}
