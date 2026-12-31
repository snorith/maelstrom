import { isExpectedRevision } from "../wound-database.mjs";

const TYPE_ICONS = {
	ability: "icons/svg/aura.svg",
	weapon: "icons/svg/combat.svg"
};

export class MaelstromItem extends Item {
	/** Only the wound coordinator creates revisions. Other items in the same request still go through. */
	async _preCreate(data, options, user) {
		// A GM puts back a record that was deleted or changed outside the wound controls.
		const restoring = (options?.maelstromRepair || options?.restoreDelta) && user?.isGM;
		if (this.flags?.maelstrom?.woundJournal && !isExpectedRevision(this) && !restoring) {
			console.warn("Maelstrom | Refused a wound journal record created outside the wound coordinator.");
			return false;
		}
		return super._preCreate(data, options, user);
	}

	/** Journal revisions are append-only through supported document APIs. */
	async _preUpdate(changes, options, user) {
		if (this.getFlag("maelstrom", "woundJournal") || foundry.utils.hasProperty(changes, "flags.maelstrom.woundJournal")) throw new Error("Wound journal revisions are immutable.");
		return super._preUpdate(changes, options, user);
	}

	async _preDelete(options, user) {
		if (this.getFlag("maelstrom", "woundJournal") && !(options.maelstromRepair && user.isGM)) throw new Error("Wound journal revisions cannot be deleted individually.");
		return super._preDelete(options, user);
	}

	/** Per-type default icons (SPEC §2.1/§2.2). */
	static getDefaultArtwork(itemData) {
		const img = TYPE_ICONS[itemData?.type];
		return img ? { img } : super.getDefaultArtwork(itemData);
	}
}
