/** Foundry expects a string, including when rendering numeric dialog fields. */
export function escapeHTML(value) {
	return foundry.utils.escapeHTML(String(value ?? ""));
}

export function zeroBlank(value) {
	return Number.isFinite(value) && value !== 0 ? value : "";
}

export function formatSigned(value) {
	if (!Number.isFinite(value)) return "";
	return value > 0 ? "+" + value : String(value);
}
