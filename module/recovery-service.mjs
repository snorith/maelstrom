import { readWoundJournal, legacyTokenWoundOverrides } from "./wound-journal.mjs";
import { woundStatus, actionErrorText } from "./wound-service.mjs";
import { woundRequestId } from "./wound-ids.mjs";
import { canonical } from "./encounter.mjs";
import { advanceRound } from "./combat-rules.mjs";
import { autoRoundsEnabled } from "./settings.mjs";
import { escapeHTML } from "./display.mjs";

export function headFor(actor) {
	return readWoundJournal(Array.from(actor.items, item => item._source ?? item), actor.uuid,
		actor.system._source.wounds, legacyTokenWoundOverrides(actor));
}

export async function commit(actor, head, after, label, event = "edit:" + woundRequestId(), extra = {}) {
	if (!game.user.isGM || woundStatus(actor) !== "ready") throw new Error(game.i18n.localize("MAELSTROM.combat.checkGmConnectionAndPendingWoundRequests"));
	const operation = { type:"encounter", event, revision:head.history.last?.revision ?? 0,
		before:head.state, after:canonical(after), label, ...extra };
	await actor.applyWoundOperation(operation);
}

export async function tick(actor, combatId, round) {
	if (woundStatus(actor) !== "ready") throw new Error(game.i18n.localize("MAELSTROM.combat.checkPendingWoundRequests"));
	const head = headFor(actor);
	const event = "round:" + combatId + ":" + round;
	if (head.history.events.has(event)) return;
	const after = canonical(advanceRound(head.state));
	if (JSON.stringify(after) === JSON.stringify(head.state)) return;
	await commit(actor,head,after,"Completed round " + round,event);
}

let queue = Promise.resolve();
export function trackRounds(combat, changes) {
	if (!autoRoundsEnabled() || game.users.activeGM?.id !== game.user.id
		|| !Object.hasOwn(changes,"round")) return;
	const previous = combat.previous?.round;
	if (changes.round > 1 && !(previous > 0)) return ui.notifications.warn(game.i18n.localize("MAELSTROM.combat.missingRoundHistoryReviewMissedRounds"),{permanent:true});
	if (!(previous > 0 && changes.round > previous)) return;
	if (changes.round !== previous + 1) return ui.notifications.warn(game.i18n.localize("MAELSTROM.combat.roundJumpReviewEachAffectedActorAnd"),{permanent:true});
	const actors = new Map();
	for (const c of combat.combatants) if (c.actor?.type === "character") actors.set(c.actor.uuid,c.actor);
	queue = queue.then(async () => {
		for (const actor of actors.values()) {
			try {
				if (game.users.activeGM?.id !== game.user.id) throw new Error(game.i18n.localize("MAELSTROM.combat.gmChanged"));
				await tick(actor,combat.id,previous);
			} catch (error) {
				// An unconfirmed write retries itself. Anything else needs the GM.
				const advice = error.code === "retryableWrite" ? "" : "check history and retry missed round. ";
				ui.notifications.warn(escapeHTML(actor.name) + " round " + previous + ": " + advice
					+ (error.notified ? "" : actionErrorText(error)),{permanent:true});
			}
		}
	});
	return queue;
}

// The item creation broadcast reaches each owner, including players who
// did not initiate the change. Never expose private wounds in public chat.
export function notifyStatus(item) {
	const entry = item.flags?.maelstrom?.woundJournal;
	const actor = item.parent;
	if (!actor?.isOwner || !entry || entry.error || entry.scope !== actor.uuid) return;
	const before = entry.baseline ?? actor.items.find(i => {
		const prior = i.flags?.maelstrom?.woundJournal;
		return prior?.scope === entry.scope && prior.revision === entry.revision - 1;
	})?.flags.maelstrom.woundJournal.state;
	if (!before) return;
	const end = actor.system.attributes.endurance.current;
	const status = state => {
		const n = state.wounds.reduce((a,b)=>a+b,0);
		if (state.encounter?.dead || n > end + 20) return "dead";
		if (state.encounter?.down || n > end) return "unconscious";
	};
	const current = status(entry.state);
	if (current && current !== status(before)) ui.notifications.warn(escapeHTML(actor.name) + " is " + current + ".");
}
