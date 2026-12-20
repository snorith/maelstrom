/** The sheet can store any edition's kind. Only Gothic attacks allow firearms. */
export const WEAPON_KINDS = Object.freeze({
	sharp: "Edged / pointed", blunt: "Blunt", firearm: "Firearm (Gothic)", other: "Other"
});

export function attackKinds(edition) {
	const kinds = { ...WEAPON_KINDS };
	if (edition === 2) kinds.firearm = game.i18n.localize("MAELSTROM.combat.firearm");
	else delete kinds.firearm;
	return kinds;
}
