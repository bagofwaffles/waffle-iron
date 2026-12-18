// SPDX-License-Identifier: GPL-2.0-or-later
//
// Which of the page's jobs a unit's running OS allows. A job is listed here only once an OS
// release is known not to take it: { min, max } are the first and last releases that do, either
// left out when there is no such end. A job not listed, or an OS version not read, is allowed.

export const LIMITS = {
	'op-xy': { install: {}, dev: {} },
	'op-1-field': { install: {}, dev: {} },
};

// "1.2.10" against "1.2.6": below zero, zero or above, by each number in turn.
export function compareVersions(a, b) {
	const parts = (v) => String(v).split(/[^0-9]+/).filter(Boolean).map(Number);
	const x = parts(a), y = parts(b);
	for (let k = 0; k < Math.max(x.length, y.length); k++)
		if ((x[k] || 0) !== (y[k] || 0))
			return (x[k] || 0) - (y[k] || 0);
	return 0;
}

// Whether the job ('install' or 'dev') works on that unit's OS release.
export function allowed(unit, job, osVersion, limits = LIMITS) {
	const limit = ((limits[unit] || {})[job]) || {};
	if (!osVersion || !/\d/.test(osVersion))
		return true;
	return !(limit.min && compareVersions(osVersion, limit.min) < 0) &&
		!(limit.max && compareVersions(osVersion, limit.max) > 0);
}
