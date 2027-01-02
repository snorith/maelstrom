import { OUTCOMES, combatOutcome, opposed, damageResult, specialTable } from "../combat-rules.mjs";
import { ask, select, number, injuryFields, addCondition } from "../apps/recovery.mjs";
import { headFor, commit } from "../recovery-service.mjs";
import { counterStands } from "../wound-journal.mjs";
import { edition } from "../settings.mjs";
import { SYSTEM_ID } from "../constants.mjs";
import { escapeHTML } from "../display.mjs";
import { actionErrorText, isActiveGM, writesKey, untilDisconnect } from "../wound-service.mjs";
import { attackKinds } from "../weapon-kinds.mjs";
import { stackNamedTerms } from "../rolls.mjs";
import { describeTarget } from "../roll-target.mjs";
import {
	defaultRollMode, evaluateRoll, messageModeOption, normalizeRollMode, renderTermsHTML, renderFloorHTML, rollModeOptions
} from "../ability-rolls.mjs";

const weapons = actor => actor.items.filter(i => i.type === "weapon");
const choices = actor => Object.fromEntries(weapons(actor).map(i => [i.id,i.name]));
const card = msg => msg?.flags?.maelstrom?.exchange;
const owner = (actor,user) => user?.isGM || (user && actor.testUserPermission(user,"OWNER"));
/*
 * A card's author can delete it, conceal it or rewrite its roll after seeing the
 * result, and the server allows it. So the active GM keeps its own record, in a
 * world setting that players cannot write: each attack as it was posted, and the
 * defence that was selected for it at the moment that defence was posted. An
 * attack that no longer matches is void. A selected defence that no longer
 * matches is withdrawn, and only a GM rolls it again. Nothing here trusts a card
 * as it is now. Attacks posted with no GM connected are recorded as found when
 * one returns. Until then, and for any attack the GM has no record of, nothing is
 * offered: a fresh attack is needed.
 *
 * The record is no more private than the cards: the server sends every chat
 * message, whispered or blind, to every client, and only the client hides it.
 * What a card held is dropped from the record once the card is withdrawn.
 */
const LEDGER = "exchangeLedger", FLOOR = "exchangeFloor", LEDGER_SIZE = 300, SPENT_SIZE = 2000, LEDGER_WARN = 3, LEDGER_TRIES = 10;
let ledger, ledgerQueued = false, ledgerWriting = false, raised = 0, ledgerTries = 0, ledgerTimer;
// The server stamps this and ignores a client's value, so an author cannot move it.
const createdAt = message => message?._stats?.createdTime ?? 0;
// No attack created at or before this is learnt: older spent records have been forgotten.
const storedFloor = () => game.settings.get(SYSTEM_ID,FLOOR) ?? 0;
const floor = () => Math.max(raised,storedFloor());
// A withdrawn card's content is no longer compared with anything, so it is not kept.
function lean(entry) {
	const {print:_card,...attack} = entry, {print:_reply,...defence} = entry.defence ?? {};
	return {...(entry.void ? attack : entry),...(entry.defence?.warned && {defence})};
}
const storedRecords = () => game.settings.get(SYSTEM_ID,LEDGER) ?? {};
/*
 * Withdrawals this window made that never reached storage. When another GM becomes the active one
 * the working copy is dropped, because it is older than what that GM stores. These marks are kept:
 * a card withdrawn here must not become usable here again because the record of it was lost.
 */
const unsent = new Map();
const isWithdrawal = entry => !!entry && !!(entry.void || entry.defence?.warned);
function withUnsent(stored) {
	if (!unsent.size) return stored;
	const all = {...stored};
	for (const [id,mark] of unsent) {
		// A record that was dropped altogether stays dropped.
		if (all[id] === 0) continue;
		// An attack whose record never reached storage either is known by the copy kept with the mark.
		all[id] = lean({...(mark.print && {print:mark.print}),...all[id],...(mark.void && {void:true}),...(mark.defence && {defence:{id:mark.defence,warned:true}})});
	}
	return all;
}
function dropCopy() {
	const stored = storedRecords();
	for (const [id,entry] of Object.entries(ledger ?? {})) {
		if (!isWithdrawal(entry) || JSON.stringify(stored[id]) === JSON.stringify(entry)) continue;
		// With the attack as it was recorded, when it still counts: its defence is the GM's to roll again.
		unsent.set(id,{void:!!entry.void,defence:entry.defence?.warned ? entry.defence.id : undefined,print:entry.void ? undefined : entry.print});
	}
	// Not trimmed: each mark is one card a player withdrew, and forgetting one would make that card usable again.
	ledger = undefined;
	ledgerTries = 0;
}
const records = () => ledger ?? withUnsent(storedRecords());
// The stored ID, which survives the deletion of the user.
const authorId = message => { const author = message._source?.author ?? message.author; return author?.id ?? author ?? null; };
const print = message => JSON.stringify([card(message),authorId(message),!!message.blind,message.whisper ?? [],
	(message.rolls ?? []).map(roll => roll.total)]);
const intact = recorded => { const message = game.messages.get(recorded.id); return !!message && print(message) === recorded.print; };
/** Record attacks, keeping each one's place. Several changes in one tick make one write. */
function note(id, entry) {
	const all = {...records()};
	all[id] = entry && lean(entry);
	settle(all);
}
/** Trim the record to its sizes and queue its write. */
function settle(all) {
	// Withdrawn cards are counted apart, so that posting many cards cannot push one out.
	const keep = flag => Object.keys(all).filter(key => all[key] && isWithdrawal(all[key]) === flag).slice(-LEDGER_SIZE);
	const kept = new Set([...keep(true),...keep(false)]);
	// An attack that no longer fits is remembered as spent: it can never be learnt again as new.
	const spent = new Set(Object.keys(all).filter(key => !kept.has(key)).slice(-SPENT_SIZE));
	ledger = Object.fromEntries(Object.entries(all).filter(([key]) => kept.has(key) || spent.has(key)).map(([key,value]) => [key,kept.has(key) ? value : 0]));
	// A spent record that is forgotten leaves a boundary behind, so its card is still never learnt as new.
	const forgotten = Math.max(0,...Object.keys(all).filter(key => !kept.has(key) && !spent.has(key)).map(key => createdAt(game.messages.get(key))));
	// Stored with the record below, before it.
	raised = Math.max(raised,forgotten);
	// A new card starts the attempts again, without repeating the warning.
	if (ledgerTries >= LEDGER_TRIES) ledgerTries = LEDGER_WARN;
	queueLedger();
}
function queueLedger() {
	if (ledgerQueued) return;
	ledgerQueued = true;
	queueMicrotask(storeLedger);
}
// The stored value has been through JSON, which drops what the working copy holds as undefined.
const isStored = value => JSON.stringify(storedRecords()) === JSON.stringify(value);
/**
 * Store the working copy, and keep it until the stored record is seen to match:
 * core returns normally when a hook refuses a write, and a failed write throws.
 * Until then this GM still acts on the working copy, so nothing it withdrew is offered
 * again here. A failed write is tried again, and the GM is told when it keeps failing.
 */
async function storeLedger() {
	// One write at a time. While one is on its way the stored record says nothing: a later copy that
	// matches it would be taken as stored, and the earlier write would then land over it.
	if (ledgerWriting) return;
	ledgerQueued = false;
	ledgerWriting = true;
	try { await writeLedger(); }
	finally {
		ledgerWriting = false;
		// What changed meanwhile is compared with what is stored now.
		if (ledgerQueued) queueMicrotask(storeLedger);
	}
}
async function writeLedger() {
	clearTimeout(ledgerTimer);
	// Another GM keeps the record now, from what is stored: this copy is older and must not replace it.
	// A write already sent when the other GM took over cannot be recalled: core has no conditional write.
	if (!isActiveGM()) return dropCopy();
	// Active again: the withdrawals that were never stored are stored now.
	// Through the same trimming as any other change, which queues this write again.
	if (!ledger && unsent.size) return settle(records());
	const value = ledger;
	if (!value && raised <= storedFloor()) return;
	try {
		// Core never settles a write whose reply was lost with the connection.
		if (raised > storedFloor()) await untilDisconnect(() => game.settings.set(SYSTEM_ID,FLOOR,raised));
		// The trimmed record is not stored before its boundary is: the boundary is all that says the
		// attacks dropped from it were spent. Nothing is sent when the record is already the stored one.
		if (value && storedFloor() >= raised && !isStored(value) && isActiveGM()) await untilDisconnect(() => game.settings.set(SYSTEM_ID,LEDGER,value));
	} catch (error) { console.error("Maelstrom | Could not record a combat card", error); }
	// A later change has queued its own write.
	if (ledger !== value) return;
	if (storedFloor() >= raised && (!value || isStored(value))) {
		ledger = undefined;
		ledgerTries = 0;
		if (value) unsent.clear();
		return;
	}
	if (!isActiveGM()) return dropCopy();
	if (++ledgerTries === LEDGER_WARN) ui.notifications.error(game.i18n.localize("MAELSTROM.combat.ledgerNotStored"),{permanent:true});
	// It stops trying after a while, and starts again with the next card.
	if (ledgerTries < LEDGER_TRIES) ledgerTimer = setTimeout(queueLedger,Math.min(30000,500 * 2 ** ledgerTries));
}
/**
 * An attack deleted, altered or posted again by a player cannot be defended or
 * resolved. Nor can one the GM holds no record of, however the record was lost:
 * a missing record must never be worth anything to a player.
 */
function requireIntact(message) {
	const entry = records()[message.id];
	// The card is compared again here: this client may hold the altered card before the GM's withdrawal of it.
	if (!entry || entry.void || !intact({id:message.id,print:entry.print})) throw new Error(game.i18n.localize("MAELSTROM.combat.staleAttack"));
}
/** Whether a card can be the defence against this attack. Every client answers alike: nothing here depends on who is looking. */
function qualifies(reply, message, target) {
	const def = card(reply);
	return def?.stage === "defence" && def.parent === message.id && def.actor === target.uuid
		&& def.edition === edition() && owner(target,reply.author)
		&& message.blind === reply.blind && JSON.stringify(message.whisper) === JSON.stringify(reply.whisper);
}
/**
 * Whether only a GM may roll this attack's defence: the selected one was deleted or changed,
 * or no longer qualifies (its author lost the character, or a GM changed who can see it).
 * No other player's card may take its place, so without this nobody could defend at all.
 */
function gmOnlyDefence(message, target) {
	const recorded = records()[message.id]?.defence;
	// Once withdrawn it stays withdrawn: putting the card back must not let a player choose between two rolls.
	return !!recorded && (!!recorded.warned || !intact(recorded) || !qualifies(game.messages.get(recorded.id),message,target));
}

// Follow-ups inherit the exact recipients, even if the active GM list changes.
export async function postRoll(roll, data, mode, parent) {
	if (!parent?.whisper?.length) return roll.toMessage(data,messageModeOption(mode));
	const prepared = await roll.toMessage(data,{...messageModeOption(mode),create:false});
	prepared.whisper = [...parent.whisper];
	prepared.blind = !!parent.blind;
	return ChatMessage.create(prepared);
}

function modeFor(message) {
	if (!message.whisper?.length) return "public";
	if (message.blind) return "blind";
	return message.whisper.every(id => id === message.author?.id) ? "self" : "gm";
}

// Cards and receipts store outcome ids. These supply only the displayed words.
const outcomeText = outcome => game.i18n.localize("MAELSTROM.roll.outcome." + outcome);
const resultText = result => game.i18n.localize("MAELSTROM.combatResult." + result);

function specialText({ result, category, page, roll, gap }) {
	return [resultText(result), game.i18n.localize("MAELSTROM.special." + category),
		game.i18n.format("MAELSTROM.special.page", { page }), game.i18n.format("MAELSTROM.special.roll", { roll }),
		gap ? game.i18n.localize("MAELSTROM.special.gap") : ""].filter(Boolean).join(" · ");
}

function targetNumber(actor, attribute, weapon, defending, situation) {
	if (!Number.isFinite(actor.system.attributes[attribute]?.current)) throw new Error(game.i18n.localize("MAELSTROM.combat.checkTheSelectedAttribute"));
	const { base, modifiers } = describeTarget(actor, attribute, [
		{ label: weapon?.name, value: defending ? weapon?.system.ds : weapon?.system.as },
		{ label: game.i18n.localize("MAELSTROM.check.term.situation"), value: situation }
	]);
	return stackNamedTerms(base, modifiers);
}

async function check(actor, attribute, weapon, situation, title, flags, mode, automatic = false, parent) {
	if (!Number.isInteger(situation) || Math.abs(situation) > 1000) throw new Error(game.i18n.localize("MAELSTROM.combat.invalidCheckRequestAFreshRoll"));
	const target = targetNumber(actor,attribute,weapon,flags.stage === "defence",situation);
	const roll = await evaluateRoll(new Roll("1d100"),mode);
	const outcome = automatic ? "criticalfail" : combatOutcome(roll.total,target.total,edition());
	const result = flags.stage === "defence" ? opposed(card(parent).outcome,outcome) :
		flags.free ? opposed(outcome,"fail") : "";
	const verdict = [automatic ? game.i18n.localize("MAELSTROM.combat.unconscious") : "", outcomeText(outcome)].filter(Boolean).join(" · ");
	const flavor = `<h3>${escapeHTML(title)}</h3>${renderTermsHTML(target)}${renderFloorHTML(target)}<p>${escapeHTML(game.i18n.format("MAELSTROM.roll.outcome.attribute.value.modified", { value: target.total }))}</p><strong>${escapeHTML(verdict)}</strong>`
		+ (result ? `<p>${escapeHTML(game.i18n.format("MAELSTROM.combat.resultLine", { result: resultText(result) }))}</p>` : "");
	return postRoll(roll,{speaker:ChatMessage.getSpeaker({actor}),flavor,
		flags:{maelstrom:{exchange:{...flags,outcome,situation,threshold:target.total,edition:edition()}}}},mode,parent);
}

function binding(message) {
	const f = card(message);
	if (!message?.isContentVisible || f?.stage !== "attack" || f.edition !== edition()) throw new Error(game.i18n.localize("MAELSTROM.combat.attackUnavailableOrEditionChanged"));
	const source = fromUuidSync(f.source);
	const token = fromUuidSync(f.token);
	const target = token?.actor;
	const weapon = source?.items?.get(f.weapon);
	if (typeof f.free !== "boolean" || typeof f.missile !== "boolean" || !OUTCOMES.includes(f.outcome)
		|| !f.source || !f.token || !source || source.documentName !== "Actor" || token?.documentName !== "Token" || !target || target.uuid !== f.target
		|| !owner(source,message.author) || weapon?.type !== "weapon" || weapon.system.damage !== f.formula
		|| !Object.hasOwn(attackKinds(edition()),f.kind)) throw new Error(game.i18n.localize("MAELSTROM.combat.staleAttack"));
	return {source,target,weapon,f};
}

export async function attack(actor, item, counter = null) {
	if (!actor.isOwner || item?.type !== "weapon" || item.parent?.uuid !== actor.uuid) return;
	const targets = [...game.user.targets];
	const token = counter?.token ?? targets[0]?.document;
	if ((!counter && targets.length !== 1) || token?.actor?.type !== "character" || token.actor.uuid === actor.uuid)
		throw new Error(game.i18n.localize("MAELSTROM.combat.targetOneOtherCharacterToken"));
	const types = attackKinds(edition());
	const modes = Object.fromEntries(rollModeOptions().map(({id,label}) =>
		[id, id === normalizeRollMode("self") ? game.i18n.localize("MAELSTROM.combat.selfOnlyPractice") : game.i18n.localize(label)]));
	const skill = item.system.attributes.attack;
	const data = await ask(counter ? game.i18n.localize("MAELSTROM.combat.freeAttackNoSpecialOptions") : game.i18n.localize("MAELSTROM.combat.attack"),
		`<strong>${escapeHTML(item.name)} → ${escapeHTML(token.name)}</strong>`
		+ (actor.system.isDead || actor.system.isUnconscious || actor.system.encounter?.stun ? "<b>" + escapeHTML(game.i18n.localize("MAELSTROM.combat.incapacitated")) + "</b>" : "")
		+ select("kind",game.i18n.localize("MAELSTROM.combat.weaponType"),{"":game.i18n.localize("MAELSTROM.combat.chooseAType"),...types},item.system.kind)
		+ select("route",game.i18n.localize("MAELSTROM.combat.fumbleTable"),{hand:game.i18n.localize("MAELSTROM.combat.handThrown"),missile:game.i18n.localize("MAELSTROM.combat.missile")},skill==="missile"?"missile":"hand")
		+ number("situation",game.i18n.localize("MAELSTROM.combat.situationalModifier"),0,-1000,1000)
		+ (counter ? "" : select("mode",game.i18n.localize("MAELSTROM.combat.visibility"),modes,defaultRollMode())), game.i18n.localize("MAELSTROM.combat.rollAttack"));
	if (!data) return;
	if (!data.kind || !Object.hasOwn(types,data.kind)) throw new Error(game.i18n.localize("MAELSTROM.combat.chooseAWeaponType"));
	const mode = normalizeRollMode(counter?.mode ?? data.mode, "");
	if (!mode) return;
	return check(actor,skill,item,+data.situation,item.name + " → " + token.name,{
		stage:mode === normalizeRollMode("self") && !counter ? "practice" : "attack",source:actor.uuid,token:token.uuid,target:token.actor.uuid,
		weapon:item.id,formula:item.system.damage,kind:data.kind,missile:data.route==="missile",free:!!counter,origin:counter?.parent.id ?? ""
	},mode,false,counter?.parent);
}

// Two clients can open the prompt concurrently. Only the first matching
// reply in chat order is eligible, even when both posted before broadcast.
function selectedDefence(message,target) {
	const recorded = records()[message.id]?.defence, gmOnly = gmOnlyDefence(message,target);
	// A defence withdrawn after it was rolled is not rolled again by its player,
	// and no other card takes the place of the one the GM recorded.
	// A card withdrawn as the defence of one attack is no defence of another: its author can point it
	// at a second attack, where nothing was recorded for it.
	const withdrawn = new Set(Object.values(records()).map(entry => entry?.defence?.warned && entry.defence.id));
	const replies = Array.from(game.messages.values()).filter(reply => {
		if (withdrawn.has(reply.id)) return false;
		if (gmOnly ? !reply.author?.isGM : recorded && card(reply)?.replaces === undefined && reply.id !== recorded.id) return false;
		return qualifies(reply,message,target) && reply.isContentVisible;
	});
	// In place of a withdrawn defence only a GM roll made to replace it counts, which names it:
	// not one that was already there and lost to it. The roll a GM replacement named may be the
	// one that was withdrawn; so may the recorded one be, when the GM first saw the exchange with
	// a replacement already made.
	let selected = replies.find(reply => gmOnly ? card(reply).replaces === recorded.id : card(reply).replaces === undefined || reply.id === recorded?.id);
	// Only a GM can supersede the selected roll, by naming it. A second replacement racing the first
	// names the same roll and cannot win. The cards are not taken in chat order, which follows a
	// time the author supplies: a replacement can stand before the card it replaces.
	const seen = new Set();
	while (selected && !seen.has(selected.id)) {
		seen.add(selected.id);
		const next = replies.find(reply => reply.author.isGM && card(reply).replaces === selected.id && !seen.has(reply.id));
		if (!next) break;
		selected = next;
	}
	return selected;
}

function requireSelection(message, target, expected) {
	if (selectedDefence(message, target)?.id !== expected?.id) throw new Error(game.i18n.localize("MAELSTROM.combat.alreadyDefended"));
}

async function defend(message, stale) {
	const {target,f} = binding(message);
	if (!target.isOwner || f.free) return;
	requireIntact(message);
	requireSelection(message,target,stale);
	if ((stale || gmOnlyDefence(message,target)) && !game.user.isGM) return;
	const data = await ask(stale ? game.i18n.format("MAELSTROM.combat.replaceDefenceFor", { name: target.name })
		: game.i18n.format("MAELSTROM.combat.defendFor", { name: target.name }),select("weapon",game.i18n.localize("MAELSTROM.combat.weaponOrShield"),{"":game.i18n.localize("MAELSTROM.combat.noWeapon"),...choices(target)},"")
		+ number("situation",game.i18n.localize("MAELSTROM.combat.defenceModifierIncludingAnySplit"),0,-1000,1000),game.i18n.localize("MAELSTROM.combat.rollDefence"));
	if (!data) return;
	const item = target.items.get(data.weapon);
	const attr = item?.system.attributes.defence ?? "defence";
	const reply = {stage:"defence",parent:message.id,weapon:item?.id ?? "",actor:target.uuid};
	// A GM's roll in place of a withdrawn defence names it, which tells it from a roll that merely competed with it.
	if (!stale && gmOnlyDefence(message,target)) reply.replaces = records()[message.id].defence.id;
	binding(message);
	// The card may have been changed while the question was open.
	requireIntact(message);
	requireSelection(message,target,stale);
	if (stale) {
		if (!game.user.isGM || headFor(target).history.events.has("attack:"+message.id)) return;
		verifyCheck(message,binding(message).source,false);
		let stillStale = false;
		try { verifyCheck(stale,target,true); }
		catch { stillStale = true; }
		if (!stillStale) throw new Error(game.i18n.localize("MAELSTROM.combat.alreadyDefended"));
		reply.replaces = stale.id;
	}
	await check(target,attr,item,+data.situation,game.i18n.format("MAELSTROM.combat.defenceAgainst", { name: message.speaker.alias ?? game.i18n.localize("MAELSTROM.combat.anAttack") }),
		reply,modeFor(message),target.system.isUnconscious || target.system.isDead,message);
}

async function dice(actor, formula, title, mode, parent) {
	const roll = await evaluateRoll(new Roll(formula,actor.getRollData()),mode);
	await postRoll(roll,{speaker:ChatMessage.getSpeaker({actor}),flavor:escapeHTML(title)},mode,parent);
	return roll.total;
}

function verifyCheck(message, actor, defending) {
	const f = card(message);
	const item = f.weapon ? actor.items.get(f.weapon) : null;
	const roll = message.rolls?.[0];
	if (message.rolls?.length !== 1 || !/^1d100$/i.test(roll?.formula) || !Number.isInteger(roll.total)
		|| roll.total < 1 || roll.total > 100 || !Number.isInteger(f.situation) || Math.abs(f.situation) > 1000
		|| (f.weapon && item?.type !== "weapon") || (defending && f.actor !== actor.uuid)
		|| (f.free && !message.author?.isGM)) throw new Error(game.i18n.localize("MAELSTROM.combat.invalidCheckRequestAFreshRoll"));
	const attribute = defending ? item?.system.attributes.defence ?? "defence" : item.system.attributes.attack;
	const target = targetNumber(actor,attribute,item,defending,f.situation);
	const automatic = defending && (actor.system.isUnconscious || actor.system.isDead);
	const outcome = automatic ? "criticalfail" : combatOutcome(roll.total,target.total,edition());
	if (outcome !== f.outcome || f.threshold !== target.total) throw new Error(game.i18n.localize("MAELSTROM.combat.staleRoll"));
	return `<p>${escapeHTML(item?.name ?? game.i18n.localize("MAELSTROM.combat.unarmed"))} · ${escapeHTML(game.i18n.format("MAELSTROM.combat.rollAgainst", { roll: roll.total, target: target.total }))}</p>${renderTermsHTML(target)}`;
}

/** The record a counterattack depends on: the parent attack, in the history of the character it hit. */
const parentOf = (message, source) => ({actor:source.uuid,event:"attack:"+card(message).origin,counter:message.id});

/**
 * A counterattack counts only while the exchange that granted it still stands.
 * That is read from the wound history, never from the parent card, which its
 * author can delete or alter. The GM's commit checks the same record again.
 */
function requireParent(message, source) {
	if (!counterStands(headFor(source),parentOf(message,source)))
		throw new Error(game.i18n.localize("MAELSTROM.combat.counterNotConfirmed"));
}

async function resolve(message, reply) {
	if (!game.user.isGM) return;
	const {source,target,weapon,f} = binding(message);
	requireIntact(message);
	// A counter is posted before the parent is committed. Only the card
	// selected by the winning parent receipt can resolve, even across GMs.
	if (f.free) requireParent(message,source);
	const requires = f.free ? parentOf(message,source) : undefined;
	const def = card(reply);
	const ensureCurrent = () => {
		if (binding(message).target.uuid !== target.uuid) throw new Error(game.i18n.localize("MAELSTROM.combat.targetChanged"));
		verifyCheck(message,source,false);
		requireIntact(message);
		if (f.free) requireParent(message,source);
		else {
			requireSelection(message,target,reply);
			verifyCheck(reply,target,true);
		}
	};
	// The two characters have separate histories, so an undo can still land
	// while this result is being written. Tell the GM rather than hide it.
	const checkParentAfter = () => {
		if (!f.free) return;
		try { requireParent(message,source); }
		catch {
			ui.notifications.warn(game.i18n.format("MAELSTROM.combat.counterParentUndone", { name: escapeHTML(target.name) }),{permanent:true});
		}
	};
	if (!f.free) requireSelection(message,target,reply);
	if (!f.free && (!reply?.isContentVisible || def?.stage !== "defence" || def.parent !== message.id || !owner(target,reply.author)
		|| def.edition !== edition())) throw new Error(game.i18n.localize("MAELSTROM.combat.invalidDefence"));
	if (reply && (message.blind !== reply.blind || JSON.stringify(message.whisper) !== JSON.stringify(reply.whisper)))
		throw new Error(game.i18n.localize("MAELSTROM.combat.rollVisibilityChangedRequestAFreshDefence"));
	const mode = modeFor(message);
	const head = headFor(target);
	if (head.history.events.has("attack:"+message.id)) throw new Error(game.i18n.localize("MAELSTROM.combat.thisAttackIsAlreadyRecorded"));
	let rolls = verifyCheck(message,source,false);
	if (f.free) rolls += game.i18n.localize("MAELSTROM.combat.freeAttack");
	else {
		try { rolls += verifyCheck(reply,target,true); }
		catch (error) {
			if (await ask(game.i18n.localize("MAELSTROM.combat.replaceDefence"), escapeHTML(error.message),
				game.i18n.localize("MAELSTROM.combat.rollDefence"))) return defend(message,reply);
			return;
		}
	}
	const result = opposed(f.outcome,f.free ? "fail" : def.outcome);
	const summary = rolls + `${escapeHTML(source.name)} · ${escapeHTML(weapon.name)} (${escapeHTML(attackKinds(edition())[f.kind])}, ${escapeHTML(f.missile ? game.i18n.localize("MAELSTROM.combat.missile") : game.i18n.localize("MAELSTROM.combat.handThrown"))}) → ${escapeHTML(target.name)}<p>${escapeHTML(game.i18n.format("MAELSTROM.combat.outcomeAgainst", { attack: outcomeText(f.outcome), defence: outcomeText(f.free ? "fail" : def.outcome) }))} → <b>${escapeHTML(resultText(result))}</b></p>`;
	if (!await ask(game.i18n.localize("MAELSTROM.combat.refereeReview"),summary + game.i18n.localize("MAELSTROM.combat.checkActorsModifiersAndRollsBeforeProceeding"), game.i18n.localize("MAELSTROM.combat.resolve"))) return;
	let note = "";
	if (["critical","serious","fumble","free-fumble"].includes(result)) {
		const roll = await dice(source,"1d100",game.i18n.format("MAELSTROM.combat.specialResult", { result: resultText(result) }),mode,message);
		note = specialText(specialTable(result,f.kind,f.missile,edition(),roll));
	}
	if (["miss","bonus","free","fumble","free-fumble"].includes(result)) {
		const free = result.startsWith("free");
		const movement = free && f.missile && edition() === 2;
		const tokens = source.getActiveTokens(false,true).filter(t => t.actor?.uuid === source.uuid);
		const data = await ask(game.i18n.localize("MAELSTROM.combat.combatResult"),summary + escapeHTML(note) +
			(result === "bonus" ? game.i18n.localize("MAELSTROM.combat.defenderBonus") : "")
			+ (movement ? game.i18n.localize("MAELSTROM.combat.defenderMayMoveHalfSpeed") : free ? select("counter",game.i18n.localize("MAELSTROM.combat.optionalFreeAttack"),{"":game.i18n.localize("MAELSTROM.combat.decline"),...choices(target)},"")
			+ select("token",game.i18n.localize("MAELSTROM.combat.counterattackTarget"),Object.fromEntries(tokens.map(t => [t.uuid,t.name]))) : "")
			+ (note ? "<p>" + escapeHTML(game.i18n.localize("MAELSTROM.combat.resolveFumble")) + "</p>" : ""),game.i18n.localize("MAELSTROM.combat.acknowledge"));
		if (!data) return;
		binding(message);
		let extra = {};
		if (data.counter && free && !movement) {
			const token = tokens.find(t => t.uuid === data.token);
			if (!token) throw new Error(game.i18n.localize("MAELSTROM.combat.noAttackerToken"));
			const counter = await attack(target,target.items.get(data.counter),{token,mode,parent:message});
			if (!counter?.id) return;
			extra = {counter:counter.id};
			binding(message);
		}
		ensureCurrent();
		await commit(target,head,head.state,game.i18n.format("MAELSTROM.combat.attackLabel", { result: [resultText(result), note].filter(Boolean).join(" · ") }),"attack:"+message.id,extra,requires);
		checkParentAfter();
		return;
	}
	const data = await ask(game.i18n.localize("MAELSTROM.combat.damage"),summary + escapeHTML(note) +
		`<label>${escapeHTML(game.i18n.localize("MAELSTROM.combat.damageFormula"))}<input name="formula" required value="${escapeHTML(weapon.system.damage)}"></label>`
		+ number("armour",game.i18n.localize("MAELSTROM.combat.armourRating"),target.system.armour.ar ?? 0),game.i18n.localize("MAELSTROM.combat.rollDamage"));
	if (!data) return;
	binding(message);
	const rolled = await dice(source,data.formula,weapon.name+" · "+resultText(result),mode,message);
	const outcome = damageResult(result,rolled,+data.armour,f.kind,edition());
	if (await applyHit(target,head,message,outcome,note,undefined,ensureCurrent,requires)) checkParentAfter();
}

export async function correct(actor,head,last) {
	const message = game.messages.get(last.root);
	const {source,target,f} = binding(message);
	if (target.uuid !== actor.uuid) throw new Error(game.i18n.localize("MAELSTROM.combat.originalTargetUnavailable"));
	// The card is checked against its record as it is for the first result, before the question and
	// before the write. A corrected counterattack is recorded again, so its parent attack must still stand.
	const standing = () => {
		requireIntact(message);
		if (f.free) requireParent(message,source);
	};
	standing();
	return applyHit(actor,head,message,{damage:0,bleed:0,stun:0},"",last.revision,standing,f.free ? parentOf(message,source) : undefined);
}

async function applyHit(target,head,message,outcome,note,undo,ensureCurrent,requires) {
	const data = await ask(undo ? game.i18n.localize("MAELSTROM.combat.correctAttack") : game.i18n.format("MAELSTROM.combat.applyTo", { name: target.name }),
		number("damage",game.i18n.localize("MAELSTROM.combat.newWoundAfterArmour"),outcome.damage)
		+ number("bleed",game.i18n.localize("MAELSTROM.combat.additionalBloodLossPerRound"),outcome.bleed)
		+ number("stun",game.i18n.localize("MAELSTROM.combat.stunRounds"),outcome.stun)
		+ '<label><input type="checkbox" name="dead">' + escapeHTML(game.i18n.localize("MAELSTROM.combat.fatalResult")) + "</label>" + injuryFields(target,note),game.i18n.localize("MAELSTROM.combat.confirm"));
	if (!data) return;
	if (binding(message).target.uuid !== target.uuid) throw new Error(game.i18n.localize("MAELSTROM.combat.targetChanged"));
	const next = structuredClone(head.state);
	const e = next.encounter ??= {};
	if (+data.damage) {
		const slot = next.wounds.findIndex((v,i) => i < 10 && (v === null || v <= 0));
		if (slot < 0) throw new Error(game.i18n.format("MAELSTROM.combat.trackFull", { damage: data.damage }));
		next.wounds[slot] = +data.damage;
	}
	next.bloodloss = (next.bloodloss ?? 0) + +data.bleed;
	e.stun = Math.max(e.stun || 0,+data.stun);
	if (data.dead) e.dead = true;
	addCondition(e,data);
	const key = undo ? "correction:"+message.id+":"+undo : "attack:"+message.id;
	ensureCurrent?.();
	await commit(target,head,next,game.i18n.format("MAELSTROM.combat.attackDamageLabel", { damage: data.damage }),key,{},requires);
	return true;
}

export function renderExchange(message,html) {
	const f = card(message);
	if (!message.isContentVisible || !["attack","defence"].includes(f?.stage)) return;
	const original = f.stage === "attack" ? message : game.messages.get(f.parent);
	if (!original?.isContentVisible) return;
	const resolving = f.stage === "defence" || f.free;
	if (resolving && !game.user.isGM) return;
	try {
		const {target} = binding(original);
		requireIntact(original);
		if (!target.isOwner || (!resolving && !game.user.isGM && gmOnlyDefence(original,target))) return;
		const first = selectedDefence(original,target);
		if (!resolving && first) return;
		if (f.stage === "defence" && first?.id !== message.id) return;
	} catch { return; }
	const button = document.createElement("button");
	button.type = "button";
	button.textContent = resolving ? game.i18n.localize("MAELSTROM.combat.resolveAttack") : game.i18n.localize("MAELSTROM.combat.defend");
	button.addEventListener("click",async () => {
		button.disabled = true;
		try {
			if (resolving) await resolve(original,message);
			else await defend(original);
		} catch (error) { if (!error.notified) ui.notifications.warn(actionErrorText(error)); }
		finally { button.disabled = false; }
	});
	html.append(button);
}

const stageOf = message => card(message)?.stage;
const attackEntry = message => ({print:print(message)});
const warnWithdrawn = (key, user, attack) => ui.notifications.warn(game.i18n.format("MAELSTROM.combat.cardWithdrawn." + key, {
	user: escapeHTML(user?.name ?? ""), name: escapeHTML(fromUuidSync(card(attack)?.target ?? "")?.name ?? "")
}),{permanent:true});

/** Record the defence that is selected for an attack, once. */
function recordDefence(attack) {
	const entry = records()[attack?.id];
	if (!entry || entry.void || entry.defence) return;
	try {
		// Whether the attack can be resolved at this moment is not asked: its author can make it
		// unresolvable for as long as the defence takes (a changed weapon formula) and then put it
		// right, and a defence left unrecorded could be deleted and rolled again.
		const f = card(attack), target = fromUuidSync(f.token)?.actor;
		const reply = target?.uuid === f.target && selectedDefence(attack,target);
		if (reply) note(attack.id,{...entry,defence:{id:reply.id,print:print(reply)}});
	} catch { /* A target that cannot be found has no defence to record. */ }
}

// Messages a player posted under an ID it chose, as seen by this client since it loaded.
const chosen = new Set();
/** The active GM records each attack as it is posted, and the defence selected for it. */
export function recordExchange(message, userId, options) {
	// Kept whatever the message is now: it can be made an attack by an update later.
	if (options?.keepId && !game.users.get(userId)?.isGM) chosen.add(message.id);
	if (!isActiveGM()) return;
	if (stageOf(message) === "defence") return recordDefence(game.messages.get(card(message).parent));
	if (stageOf(message) !== "attack") return;
	const known = records()[message.id], user = game.users.get(userId);
	// An ID seen before is a card deleted and posted again, perhaps with another roll. So is one the
	// author chose (the server keeps a given ID only when asked to, and says so): the record of the
	// card it had before may have been forgotten, and its new creation time is past the boundary.
	if ((known !== undefined || options?.keepId) && !user?.isGM) {
		if (known !== 0) note(message.id,{...known,void:true});
		return warnWithdrawn("attack",user,message);
	}
	learnAttack(message,true);
}

/** A card was changed, or deleted when `changes` is absent. */
export function watchExchange(message, changes, userId) {
	if (!isActiveGM()) return;
	const all = records(), known = all[message.id], user = game.users.get(userId);
	const parent = Object.keys(all).find(id => all[id]?.defence?.id === message.id);
	if (user?.isGM) {
		// A GM's own change or deletion is deliberate, and becomes the record. It does not
		// clear a withdrawal: a void attack stays void and a withdrawn defence stays the GM's to roll.
		if (known) note(message.id,!changes ? 0 : known.void ? known : {...known,...attackEntry(message)});
		if (parent && !all[parent].defence.warned) note(parent,{...all[parent],defence:changes ? {id:message.id,print:print(message)} : undefined});
	} else if (known && !known.void && !(changes && print(message) === known.print)) {
		note(message.id,{...known,void:true});
		// The record names the card as it was posted. One rebuilt from a withdrawal alone holds no copy.
		const attack = changes || !known.print ? message : {flags:{maelstrom:{exchange:JSON.parse(known.print)[0]}}};
		warnWithdrawn(changes ? "attack" : "attackDeleted",user,attack);
	} else if (parent && !all[parent].defence.warned && !(changes && print(message) === all[parent].defence.print)) {
		note(parent,{...records()[parent],defence:{...all[parent].defence,warned:true}});
		warnWithdrawn("defence",user,game.messages.get(parent));
	}
	// A message that becomes a usable card by anyone's update, of its flags or of who can see it,
	// is recorded as if it had just been posted.
	if (!changes || known !== undefined || parent) return;
	if (stageOf(message) === "defence") recordDefence(game.messages.get(card(message).parent));
	else if (stageOf(message) === "attack") learnAttack(message);
}

/** `posted` is a card seen as it is created. Any other must carry the server's creation time, past the boundary. */
function learnAttack(message, posted = false) {
	const known = records()[message.id];
	if (known === 0) return;
	if (!known) {
		if ((floor() || !posted) && !(createdAt(message) > floor())) return;
		// A message posted under a chosen ID that an update has since made an attack is a card posted again.
		if (chosen.has(message.id)) {
			note(message.id,{void:true});
			return warnWithdrawn("attack",game.users.get(authorId(message)),message);
		}
		// The record is what makes the attack usable, so it is checked without one.
		try { binding(message); } catch { return; }
		note(message.id,attackEntry(message));
	}
	recordDefence(message);
}

/** Catch up when a GM arrives: cards deleted or changed meanwhile are found, and new attacks recorded. */
export function auditExchanges() {
	if (!isActiveGM()) return;
	let count = 0;
	for (const [id,entry] of Object.entries(records())) {
		if (!entry) continue;
		if (!entry.void && !intact({id,print:entry.print})) {
			note(id,{...entry,void:true});
			count++;
		} else if (entry.defence && !entry.defence.warned && !intact(entry.defence)) {
			note(id,{...entry,defence:{...entry.defence,warned:true}});
			count++;
		}
	}
	// Only recent cards: an old attack that was dropped is not learnt again. The older ones are
	// recorded as spent, by ID, or an update of one would later be taken for a card that became usable.
	// They go in ahead of the rest, oldest first, so that when there are too many the oldest are the
	// ones forgotten. Recent and oldest are by the server's creation time: the chat log is in the order
	// of a time the author supplies, which must not decide what is read or where the boundary falls.
	const attacks = Array.from(game.messages.values()).filter(message => stageOf(message) === "attack")
		.sort((a,b) => createdAt(a) - createdAt(b));
	const known = records();
	const old = attacks.slice(0,-LEDGER_SIZE).filter(message => known[message.id] === undefined).map(message => [message.id,0]);
	if (old.length) settle({...Object.fromEntries(old),...known});
	attacks.slice(-LEDGER_SIZE).forEach(message => learnAttack(message));
	// Withdrawals from an earlier spell as the active GM that never reached storage are stored now.
	if (unsent.size) queueLedger();
	if (count) ui.notifications.warn(game.i18n.format("MAELSTROM.combat.cardWithdrawn.offline",{count}),{permanent:true});
}

// Every client redraws the cards a withdrawal affects, so a Defend button is not left behind.
// A newly recorded attack is redrawn too: its Defend button waits for the record.
// So is one whose record changed with a GM's edit of the card: every client compares the two,
// and the card was last drawn against the old record.
const redrawn = new Map();
export function ledgerChanged(value) {
	// A window that is no longer the active GM reads what the active one stored, not its own unsent copy.
	if (ledger && !isActiveGM()) dropCopy();
	else if (unsent.size && isActiveGM()) queueLedger();
	// Only a card that is on screen: core would append an old one to the end of the log.
	const draw = (...ids) => {
		for (const message of ids.map(id => game.messages.get(id))) {
			if (message && document.querySelector?.(`.chat-message[data-message-id="${message.id}"]`)) ui.chat?.updateMessage?.(message);
		}
	};
	// A record that became spent or was forgotten can no longer be used: its cards lose their
	// buttons, once, and it is not drawn again.
	for (const [id,state] of redrawn) {
		if (value?.[id]) continue;
		redrawn.delete(id);
		draw(id,JSON.parse(state).defence?.id);
	}
	for (const [id,entry] of Object.entries(value ?? {})) {
		const state = JSON.stringify(entry);
		if (!entry || redrawn.get(id) === state) continue;
		redrawn.set(id,state);
		draw(id,entry.defence?.id);
	}
}

/** Who owns a character decides who may defend it, and whether a recorded defence still counts: the cards on screen are drawn again. */
export function ownershipChanged(_actor, changes) {
	if (!writesKey(changes,"ownership")) return;
	for (const element of document.querySelectorAll?.(".chat-message[data-message-id]") ?? []) {
		const message = game.messages.get(element.dataset.messageId);
		if (["attack","defence"].includes(stageOf(message))) ui.chat?.updateMessage?.(message);
	}
}
