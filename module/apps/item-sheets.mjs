import { CHECK_MODES } from "../data/ability-data.mjs";
import { weaponKinds } from "../weapon-kinds.mjs";
import { ATTRIBUTES } from "../data/character-data.mjs";
import { SYSTEM_ID } from "../constants.mjs";
import { UnsavedTextMixin } from "./unsaved-text.mjs";

const { HandlebarsApplicationMixin } = foundry.applications.api;
const { ItemSheetV2 } = foundry.applications.sheets;

class MaelstromItemSheetBase extends UnsavedTextMixin(HandlebarsApplicationMixin(ItemSheetV2)) {
	static DEFAULT_OPTIONS = {
		classes: ["maelstrom", "sheet", "item"],
		position: { width: 550, height: 620 },
		window: { resizable: true },
		form: { submitOnChange: true, closeOnSubmit: false }
	};

	static TABS = {
		primary: {
			tabs: [
				{ id: "attributes", label: "MAELSTROM.item.tabs.attributes" },
				{ id: "description", label: "MAELSTROM.item.tabs.description" }
			],
			initial: "attributes"
		}
	};

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const item = this.item;

		context.item = item;
		context.system = item.system;
		context.fields = item.system.schema.fields;
		context.editable = this.isEditable;
		context.notEditable = !this.isEditable;
		context.tabs = this._prepareTabs("primary");

		context.enrichedNotes = await foundry.applications.ux.TextEditor.enrichHTML(
			item.system.notes,
			{ relativeTo: item, secrets: item.isOwner }
		);

		return context;
	}

	/** Whether a redraw of the notes was skipped for an open editor. */
	#skipped = false;

	async _onFirstRender(context, options) {
		await super._onFirstRender(context, options);
		// Draw the notes that were skipped while their editor was open. A save redraws them itself.
		this.element.addEventListener("close", ({ target }) => {
			if (!this.#skipped || !target.matches?.("prose-mirror")) return;
			this.#skipped = false;
			this.render({ parts: ["description"] });
		});
	}

	async _onRender(context, options) {
		await super._onRender(context, options);
		this._submitUnfocused();
	}

	/** Redrawing the notes would close an editor that is in use and discard its text. */
	_replaceHTML(result, content, options) {
		if (result.description) {
			this.#skipped = this.isEditable && !!content.querySelector("prose-mirror")?.hasAttribute("open");
			if (this.#skipped) delete result.description;
		}
		return super._replaceHTML(result, content, options);
	}

	_processFormData(event, form, formData) {
		const data = super._processFormData(event, form, formData);
		// An open editor is not redrawn, so its text may be older than the item's: only its own save sends it.
		if (event?.target?.name !== "system.notes") delete data.system?.notes;
		return data;
	}

	async _preparePartContext(partId, context, options) {
		context = await super._preparePartContext(partId, context, options);
		if (partId in (context.tabs ?? {})) context.tab = context.tabs[partId];
		return context;
	}
}

export class MaelstromAbilitySheet extends MaelstromItemSheetBase {
	static PARTS = {
		header: { template: `systems/${SYSTEM_ID}/templates/item/item-header.hbs` },
		tabs: { template: "templates/generic/tab-navigation.hbs" },
		attributes: { template: `systems/${SYSTEM_ID}/templates/item/ability-attributes.hbs`, scrollable: [""] },
		description: { template: `systems/${SYSTEM_ID}/templates/item/item-description.hbs`, scrollable: [""] }
	};

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const check = this.item.system.check;
		const label = (key) => game.i18n.localize(key);
		context.checkModeChoices = Object.fromEntries(
			CHECK_MODES.map(mode => [mode, label("MAELSTROM.check.mode." + mode)])
		);
		context.checkAttributeChoices = {
			"": label("MAELSTROM.check.attribute.choose"),
			...Object.fromEntries(ATTRIBUTES.map((key) => [key, label(`MAELSTROM.attribute.name.${key}`)]))
		};
		context.showAttributeCheck = check.mode === "attribute";
		context.showFormulaCheck = check.mode === "formula";
		return context;
	}
}

export class MaelstromWeaponSheet extends MaelstromItemSheetBase {
	static PARTS = {
		header: { template: `systems/${SYSTEM_ID}/templates/item/item-header.hbs` },
		tabs: { template: "templates/generic/tab-navigation.hbs" },
		attributes: { template: `systems/${SYSTEM_ID}/templates/item/weapon-attributes.hbs`, scrollable: [""] },
		description: { template: `systems/${SYSTEM_ID}/templates/item/item-description.hbs`, scrollable: [""] }
	};

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		context.damageTypes = { "": game.i18n.localize("MAELSTROM.weaponKind.ask"), ...weaponKinds() };
		// Localized choices for the attack/defence attribute selects
		context.attributeChoices = Object.fromEntries(
			ATTRIBUTES.map((key) => [key, game.i18n.localize(`MAELSTROM.attribute.name.${key}`)])
		);
		return context;
	}
}
