import { ATTRIBUTES, normalizeBlank } from "./character-data.mjs";

const { fields } = foundry.data;

export const CHECK_MODES = ["none", "attribute", "formula"];

export class AbilityData extends foundry.abstract.TypeDataModel {
	static defineSchema() {
		return {
			rank: new fields.StringField({ initial: "" }),
			benefit: new fields.StringField({ initial: "" }),
			notes: new fields.HTMLField({ initial: "" }),
			// Rolling is opt-in: existing abilities stay "none" and keep their free-text rank.
			check: new fields.SchemaField({
				mode: new fields.StringField({ required: true, choices: CHECK_MODES, initial: "none" }),
				attribute: new fields.StringField({ required: true, blank: true, choices: ATTRIBUTES, initial: "" }),
				rankBonus: new fields.NumberField({ required: true, nullable: true, integer: true, initial: 0 }),
				modifier: new fields.NumberField({ required: true, nullable: true, integer: true, initial: 0 }),
				formula: new fields.StringField({ initial: "" })
			})
		};
	}

	static migrateData(source) {
		// Legacy `order`, `lastOrder`, `version`, `price`, `carriable` keys are
		// stripped by the schema. Only touch check keys that are present: this also
		// runs on update deltas, and invalid choices would otherwise invalidate the item.
		const check = source?.check;
		if (check && typeof check === "object") {
			normalizeBlank(check, "rankBonus");
			normalizeBlank(check, "modifier");
			if ("mode" in check && !CHECK_MODES.includes(check.mode)) check.mode = "none";
			if ("attribute" in check && check.attribute !== "" && !ATTRIBUTES.includes(check.attribute)) check.attribute = "";
		}
		return super.migrateData(source);
	}
}
