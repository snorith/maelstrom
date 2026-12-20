import {
	getRollPresets, rollModeOptions, defaultRollMode, normalizeRollMode,
	stackNamedTerms, renderTermsHTML, previewBands
} from "../ability-rolls.mjs";

const escapeHTML = (value) => foundry.utils.escapeHTML(String(value ?? ""));

/** Number from a form control; blank or invalid reads as 0. */
function numberValue(control) {
	const value = Number(control?.value);
	return Number.isFinite(value) ? value : 0;
}

/**
 * Selected preset, if the modifier still matches it. Editing the modifier by
 * hand turns it back into a plain situational modifier.
 */
export function selectedPreset(presets, index, modifier) {
	if (index === "" || index == null) return null;
	const preset = presets[Number(index)];
	return preset && preset.value === modifier ? preset : null;
}

/** Read the dialog form into the result handed back to callers. */
export function readRollForm(elements, presets, modes) {
	const modifier = numberValue(elements.modifier);
	const preset = selectedPreset(presets, elements.preset?.value, modifier);
	const result = { modifier, preset: preset?.label ?? "" };
	if (elements.rollMode) result.rollMode = normalizeRollMode(elements.rollMode.value, modes[0]?.id);
	if (elements.attribute) result.attribute = elements.attribute.value;
	return result;
}

function selectHTML(name, label, options, selected) {
	const items = options.map(({ value, text }) =>
		'<option value="' + escapeHTML(value) + '"' + (String(value) === String(selected) ? " selected" : "") + ">"
		+ escapeHTML(text) + "</option>").join("");
	return '<div class="form-group"><label>' + escapeHTML(label) + '</label><div class="form-fields">'
		+ '<select name="' + name + '">' + items + "</select></div></div>";
}

/** Preview markup: labelled terms, resulting target and outcome bands. */
export function renderPreview(stacked) {
	const bands = previewBands(stacked.total);
	const i18n = game.i18n;
	const floor = stacked.raw < 0 ? '<p class="notes">' + escapeHTML(i18n.format("MAELSTROM.check.preview.floor", { raw: stacked.raw })) + "</p>" : "";
	const critical = bands.critical >= 1 ? "1\u2013" + bands.critical : i18n.localize("MAELSTROM.check.preview.none");
	const bandText = i18n.format("MAELSTROM.check.preview.bands", {
		critical, success: bands.success, failFrom: bands.failFrom,
		failName: i18n.localize(bands.criticalFail ? "MAELSTROM.roll.outcome.criticalfail" : "MAELSTROM.roll.outcome.fail")
	});
	return renderTermsHTML(stacked)
		+ "<p><strong>" + escapeHTML(i18n.format("MAELSTROM.check.preview.target", { target: stacked.total })) + "</strong></p>"
		+ floor + '<p class="notes">' + escapeHTML(bandText) + "</p>";
}

/**
 * Prompt for a situational roll modifier (SPEC §5), with difficulty presets,
 * visibility and a live preview.
 *
 * @param {number} baseModifier - initial value shown in the input
 * @param {object} [options]
 * @param {string} [options.title] - dialog window title
 * @param {(attribute?: string) => {base: {label: string, value: number}, modifiers: object[]}} [options.describe]
 *   named terms for the preview, per selected attribute; omitted = no preview
 * @param {Record<string,string>} [options.attributeChoices] - lets the player pick the attribute
 * @param {string} [options.attribute] - initially selected attribute
 * @param {boolean} [options.formula] - formula rolls: visibility only, no modifier
 * @returns {Promise<{cancelled: true}|{cancelled: false, modifier: number, preset: string, rollMode: string, attribute?: string}>}
 */
export async function getRollModifiers(baseModifier = 0, options = {}) {
	const i18n = game.i18n;
	const { describe, attributeChoices, formula = false } = options;
	const presets = formula ? [] : getRollPresets();
	const modes = rollModeOptions();
	const initialMode = options.rollMode ? normalizeRollMode(options.rollMode) : defaultRollMode();
	const initial = Number.isFinite(baseModifier) ? baseModifier : 0;

	let content = "";
	if (attributeChoices) {
		content += selectHTML("attribute", i18n.localize("MAELSTROM.check.attribute.label"),
			Object.entries(attributeChoices).map(([value, text]) => ({ value, text })), options.attribute);
	}
	if (!formula) {
		if (presets.length) {
			content += selectHTML("preset", i18n.localize("MAELSTROM.check.preset.label"), [
				{ value: "", text: i18n.localize("MAELSTROM.check.preset.none") },
				...presets.map((p, index) => ({ value: index, text: p.label + " (" + (p.value > 0 ? "+" : "") + p.value + ")" }))
			], "");
		}
		content += '<div class="form-group"><label for="maelstrom-roll-modifier">'
			+ escapeHTML(i18n.localize("MAELSTROM.roll.modifier.label")) + "</label>"
			+ '<input type="number" name="modifier" id="maelstrom-roll-modifier" value="' + initial + '"'
			+ ' data-tooltip="' + escapeHTML(i18n.localize("MAELSTROM.roll.modifier.title")) + '" autofocus></div>';
	}
	content += selectHTML("rollMode", i18n.localize("MAELSTROM.check.visibility.label"),
		modes.map((m) => ({ value: m.id, text: i18n.localize(m.label) })), initialMode);
	if (describe) content += '<div class="maelstrom-roll-preview" aria-live="polite"></div>';

	const result = await foundry.applications.api.DialogV2.wait({
		window: { title: options.title ?? i18n.localize("MAELSTROM.roll.dialog.title") },
		content,
		rejectClose: false, // dismissing the window = cancel
		render: (event, dialog) => {
			const element = dialog?.element ?? dialog;
			const form = element?.querySelector?.("form") ?? element;
			const modifier = form?.querySelector?.('input[name="modifier"]');
			const presetSelect = form?.querySelector?.('select[name="preset"]');
			const attributeSelect = form?.querySelector?.('select[name="attribute"]');
			const preview = form?.querySelector?.(".maelstrom-roll-preview");
			const update = () => {
				if (!preview || !describe) return;
				const value = numberValue(modifier);
				const preset = selectedPreset(presets, presetSelect?.value, value);
				const { base, modifiers } = describe(attributeSelect?.value);
				const situation = { label: preset?.label ?? i18n.localize("MAELSTROM.check.term.situation"), value };
				preview.innerHTML = renderPreview(stackNamedTerms(base, [...modifiers, situation]));
			};
			presetSelect?.addEventListener("change", () => {
				const preset = presetSelect.value === "" ? null : presets[Number(presetSelect.value)];
				if (modifier) modifier.value = preset?.value ?? initial; // a preset replaces the situational value
				update();
			});
			modifier?.addEventListener("input", () => {
				if (presetSelect && !selectedPreset(presets, presetSelect.value, numberValue(modifier))) presetSelect.value = "";
				update();
			});
			attributeSelect?.addEventListener("change", update);
			update();
			// select-on-focus (SPEC §5): typing immediately replaces the default value
			modifier?.select();
		},
		buttons: [
			{
				action: "roll",
				label: i18n.localize("MAELSTROM.roll.button.continue"),
				default: true,
				// Number(), not parseInt: number inputs accept exponent notation ("1e2")
				callback: (event, button) => readRollForm(button.form.elements, presets, modes)
			},
			{
				action: "cancel",
				label: i18n.localize("MAELSTROM.roll.button.cancel")
			}
		]
	});

	if (result === null || result === undefined || result === "cancel") return { cancelled: true };
	return { cancelled: false, rollMode: initialMode, ...result };
}
