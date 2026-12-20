import { SYSTEM_ID } from "./constants.mjs";

export function edition() {
	return globalThis.game?.settings?.get(SYSTEM_ID, "characterSheet");
}

export function autoRoundsEnabled() {
	try {
		return game.settings.get(SYSTEM_ID, "autoRounds") === true;
	} catch {
		// A sheet may render before settings are registered.
		return false;
	}
}
