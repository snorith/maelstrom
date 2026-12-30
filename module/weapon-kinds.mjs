/** The sheet can store any edition's kind. Only Gothic attacks allow firearms. */
export function weaponKinds() {
	return {
		sharp: game.i18n.localize("MAELSTROM.weaponKind.sharp"),
		blunt: game.i18n.localize("MAELSTROM.weaponKind.blunt"),
		firearm: game.i18n.localize("MAELSTROM.weaponKind.firearmGothic"),
		other: game.i18n.localize("MAELSTROM.weaponKind.other")
	};
}

export function attackKinds(edition) {
	const kinds = weaponKinds();
	if (edition === 2) kinds.firearm = game.i18n.localize("MAELSTROM.combat.firearm");
	else delete kinds.firearm;
	return kinds;
}
