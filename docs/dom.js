// SPDX-License-Identifier: GPL-2.0-or-later
//
// How the page builds its elements.

// h('p.note', 'text', node, { attr }): an element with classes, attributes and children.
export function h(spec, ...kids) {
	const [tag, ...cls] = spec.split('.');
	const e = document.createElement(tag || 'div');
	if (cls.length)
		e.className = cls.join(' ');
	for (const k of kids.flat()) {
		if (k === null || k === undefined || k === false)
			continue;
		if (typeof k === 'object' && !(k instanceof Node)) {
			for (const [a, v] of Object.entries(k)) {
				if (a.startsWith('on'))
					e.addEventListener(a.slice(2), v);
				else if (v === true)
					e.setAttribute(a, '');
				else if (v !== false && v !== null && v !== undefined)
					e.setAttribute(a, v);
			}
		} else {
			e.append(k);
		}
	}
	return e;
}
export const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
