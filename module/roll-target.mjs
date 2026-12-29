import { PHYSICAL_ATTRIBUTES } from "./constants.mjs";
import { normalizeTerms } from "./rolls.mjs";
import { conditionModifier } from "./combat-rules.mjs";
import { edition } from "./settings.mjs";

/** Named terms for an attribute target, shared by sheet rolls and combat. */
export function describeTarget(actor, attribute, extra = []) {
	const { attributes, armour, encounter } = actor.system;
	const base = {
		label: game.i18n.localize("MAELSTROM.attribute.name." + attribute),
		value: attributes[attribute].current
	};
	const modifiers = [];
	// Armour penalty applies to physical attribute rolls only
	if (PHYSICAL_ATTRIBUTES.includes(attribute)) {
		modifiers.push({ label: game.i18n.localize("MAELSTROM.check.term.armour"), value: armour.penalty });
	}
	modifiers.push({
		label: game.i18n.localize("MAELSTROM.check.term.conditions"),
		value: conditionModifier(encounter, attribute, edition())
	});
	return { base, modifiers: normalizeTerms([...modifiers, ...extra]) };
}
