import { readWoundJournal, woundTotal, legacyTokenWoundOverrides } from "./wound-journal.mjs";
import { woundStatus, actionErrorText, isActiveGM } from "./wound-service.mjs";
import { woundRequestId } from "./wound-ids.mjs";
import { canonical } from "./encounter.mjs";
import { advanceRound, healthStatus } from "./combat-rules.mjs";
import { autoRoundsEnabled, edition } from "./settings.mjs";
import { escapeHTML } from "./display.mjs";

/** Replayed wound state, optionally as it stood at an earlier local revision. */
export function headFor(actor, through = Infinity) {
	const items = Array.from(actor.items, item => item._source ?? item).filter(item => {
		const entry = item.flags?.maelstrom?.woundJournal;
		return entry?.scope !== actor.uuid || entry.revision <= through;
	});
	return readWoundJournal(items, actor.uuid,
		actor.system._source.wounds, legacyTokenWoundOverrides(actor));
}

export async function commit(actor, head, after, label, event = "edit:" + woundRequestId(), extra = {}, requires) {
	if (!game.user.isGM || woundStatus(actor) !== "ready") throw new Error(game.i18n.localize("MAELSTROM.combat.woundsUnavailable"));
	const operation = { type:"encounter", event, revision:head.history.last?.revision ?? 0,
		before:head.state, after:canonical(after), label, ...extra };
	await actor.applyWoundOperation(operation, requires ? { requires } : undefined);
}

const roundEvent = (combatId, round) => "round:" + combatId + ":" + round;
/** The state after a round, or null if the round changes nothing. */
function nextRound(state) {
	const after = canonical(advanceRound(state));
	return JSON.stringify(after) === JSON.stringify(state) ? null : after;
}

export async function tick(actor, combatId, round, head) {
	if (woundStatus(actor) !== "ready") throw new Error(game.i18n.localize("MAELSTROM.combat.checkPendingWoundRequests"));
	head ??= headFor(actor);
	const event = roundEvent(combatId, round);
	if (head.history.events.has(event)) return;
	const after = nextRound(head.state);
	if (!after) return;
	await commit(actor,head,after,game.i18n.format("MAELSTROM.combat.completedRoundLabel", { round }),event);
}

const roundWarning = key => ui.notifications.warn(game.i18n.localize(key),{permanent:true});
/** Last round seen in each combat. Every client keeps this, so a new active GM can continue. */
const observed = new Map();
/** Unfinished round job per actor: the next boundary starts from its result. */
const planned = new Map();
let queue = Promise.resolve();

/** Commit a round exactly as it stood at the boundary, or not at all. */
async function runRound({ actor, combatId, round, event, before, error }) {
	if (error) throw error;
	const head = headFor(actor);
	if (head.history.events.has(event)) return;
	if (JSON.stringify(head.state) !== JSON.stringify(before)) throw new Error(game.i18n.localize("MAELSTROM.combat.roundStateChanged"));
	await tick(actor,combatId,round,head);
}

function planRound(actor, combatId, round) {
	const event = roundEvent(combatId, round);
	const job = { actor, combatId, round, event };
	try {
		const head = headFor(actor);
		if (head.history.events.has(event)) return null;
		const earlier = planned.get(actor.uuid);
		job.before = earlier?.after && !head.history.events.has(earlier.event) ? earlier.after : head.state;
		job.after = nextRound(job.before);
		if (!job.after) return null;
	} catch (error) { job.error = error; }
	planned.set(actor.uuid,job);
	return job;
}

/**
 * Process the round just completed, from the combat's live round rather than
 * combat.previous: deleting the last combatant on its turn rolls the round over
 * in memory without any combat update.
 */
export function trackRounds(combat, changes = {}) {
	const round = combat.round;
	const previous = observed.get(combat.id);
	// Core can fall back to its stored round while rebuilding turns. Only a
	// recorded round change is a rewind.
	if (round === previous || (round < previous && !Object.hasOwn(changes,"round"))) return;
	observed.set(combat.id,round);
	if (!autoRoundsEnabled() || !isActiveGM()) return;
	if (!previous) {
		if (round > 1) roundWarning("MAELSTROM.combat.missingRoundHistoryReviewMissedRounds");
		return;
	}
	if (round < previous) return;
	if (round !== previous + 1) return roundWarning("MAELSTROM.combat.roundJump");
	const actors = new Map();
	for (const c of combat.combatants) if (c.actor?.type === "character") actors.set(c.actor.uuid,c.actor);
	const jobs = Array.from(actors.values(), actor => planRound(actor,combat.id,previous)).filter(Boolean);
	queue = queue.then(async () => {
		for (const [index, job] of jobs.entries()) {
			if (!isActiveGM()) {
				const names = jobs.slice(index).map(({ actor }) => actor.name).join(", ");
				ui.notifications.warn(game.i18n.format("MAELSTROM.combat.roundHandover",
					{ round: previous, names: escapeHTML(names) }),{permanent:true});
				break;
			}
			try { await runRound(job); }
			catch (error) {
				// An unconfirmed write retries itself. Anything else needs the GM.
				const advice = error.code === "retryableWrite" ? "" : game.i18n.localize("MAELSTROM.combat.retryMissedRound");
				const details = [advice, error.notified ? "" : actionErrorText(error)].filter(Boolean).join(" ");
				ui.notifications.warn(game.i18n.format("MAELSTROM.combat.roundFailed",
					{ name: escapeHTML(job.actor.name), round: previous, details }),{permanent:true});
			}
		}
		for (const job of jobs) if (planned.get(job.actor.uuid) === job) planned.delete(job.actor.uuid);
	});
	return queue;
}

export function registerRoundTracking() {
	// Core updates the turn order just after these hooks, in the same task.
	const afterTurns = combatant => queueMicrotask(() => {
		if (combatant.parent && game.combats.has(combatant.parent.id)) trackRounds(combatant.parent);
	});
	for (const event of ["createCombatant","updateCombatant","deleteCombatant"]) Hooks.on(event,afterTurns);
	Hooks.on("createCombat",combat => observed.set(combat.id,combat.round));
	Hooks.on("updateCombat",trackRounds);
	Hooks.on("deleteCombat",combat => observed.delete(combat.id));
}

/** Start from the rounds already in play. An unsaved rollover may not have been processed. */
export function seedRounds() {
	let unsaved = false;
	for (const combat of game.combats) {
		observed.set(combat.id,combat.round);
		unsaved ||= combat.round > combat._source.round && combat._source.round > 0;
	}
	if (unsaved && autoRoundsEnabled() && isActiveGM()) roundWarning("MAELSTROM.combat.missingRoundHistoryReviewMissedRounds");
}

// The item creation broadcast reaches each owner, including players who
// did not initiate the change. Never expose private wounds in public chat.
export function notifyStatus(item) {
	const entry = item.flags?.maelstrom?.woundJournal;
	const actor = item.parent;
	if (!actor?.isOwner || !entry || entry.error || entry.scope !== actor.uuid || actor.system.woundJournalError) return;
	const status = ({ state, previousTotal }) => {
		const { dead, unconscious } = healthStatus({ previousTotal, encounter: state.encounter,
			total: woundTotal(state), endurance: actor.system.attributes.endurance.current }, edition());
		return dead ? "dead" : unconscious ? "unconscious" : null;
	};
	const before = status(entry.baseline ? { state: entry.baseline, previousTotal: entry.baselinePreviousTotal }
		: headFor(actor, entry.revision - 1));
	const current = status(headFor(actor, entry.revision));
	if (!current || current === before) return;
	const name = escapeHTML(actor.name);
	ui.notifications.warn(current === "dead" ? game.i18n.format("MAELSTROM.combat.isDead", { name })
		: game.i18n.format("MAELSTROM.combat.isUnconscious", { name }));
}
