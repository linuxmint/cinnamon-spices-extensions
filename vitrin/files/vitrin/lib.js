function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function barPadding(vertical, gap, side, inset) {
    const across = gap + inset, along = side + inset;
    return vertical
        ? { top: along, right: across, bottom: along, left: across }
        : { top: across, right: along, bottom: across, left: along };
}

function extraThickness(gap, inset, scale) {
    return 2 * (gap + inset) * scale;
}

function barBox(vertical, width, height, gap, side, scale) {
    const across = gap * scale, along = side * scale;
    const [ix, iy] = vertical ? [across, along] : [along, across];
    return { x1: ix, y1: iy, x2: width - ix, y2: height - iy };
}

function clampToContent(x, y, box, pad) {
    return [
        clamp(x, box.x + pad.left + 1, box.x + box.width - pad.right - 2),
        clamp(y, box.y + pad.top + 1, box.y + box.height - pad.bottom - 2),
    ];
}

function dodge(state, { shouldShow, mouseEntered, now, hideDelay }) {
    const leftAt = state.mouse && !mouseEntered ? now : state.leftAt;
    return { mouse: mouseEntered, leftAt, hideNow: !shouldShow && now - leftAt >= hideDelay };
}

function luminance(c) {
    return (0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue) / 255;
}

function isLight(wasLight, lum) {
    return wasLight ? lum > 0.5 : lum > 0.6;
}

function sampleBands(vertical, panel, gap, inset, scale) {
    const depth = Math.max(Math.round(inset * scale) - 1, 0);
    const start = vertical ? panel.x : panel.y;
    const size = vertical ? panel.width : panel.height;
    return [Math.floor(start + gap * scale + depth), Math.floor(start + size - gap * scale - 1 - depth)];
}

function samplePoints(vertical, region, bands, count) {
    const start = vertical ? region.y : region.x;
    const size = vertical ? region.height : region.width;
    const points = [];
    for (let i = 0; i < count; i++) {
        const along = Math.floor(start + (i + 0.5) * size / count);
        for (const band of bands)
            points.push(vertical ? [band, along] : [along, band]);
    }
    return points;
}

function outside(points, rect) {
    return points.filter(([x, y]) => x < rect.x || x >= rect.x + rect.width || y < rect.y || y >= rect.y + rect.height);
}

const HIGHLIGHT_STATES = [
    '.applet-box:hover', '.applet-box:checked', '.applet-cornerbar-box:hover',
    '.grouped-window-list-item-box:hover', '.grouped-window-list-item-box:focus',
    '.window-list-item-box:hover', '.window-list-item-box:groupFocus', '.window-list-item-box:focus',
    '.window-list-item-box:checked', '.window-list-item-box:active', '.window-list-item-box:running',
];

const ATTENTION_STATES = ['.grouped-window-list-item-demands-attention', '.window-list-item-demands-attention'];
const MENU_STATES = ['.applet-box.menu-cinnamon-org-applet:hover', '.applet-box.menu-cinnamon-org-applet:checked'];

const GLYPHS = ['StLabel', '.vitrin-glyph'];

function isGlyphIcon(styleClass, iconName) {
    const name = String(iconName ?? '');
    return (styleClass ?? '').split(' ').includes('system-status-icon') || name.includes('-symbolic') || /(^|\s)xsi-/.test(name);
}
const DARK_GLYPH = 'rgba(20, 20, 22, 0.9)';

function glyphShadow(tone, alpha) {
    const shadow = alpha > 0 ? `0 1px 3px rgba(${tone}, ${tone}, ${tone}, ${alpha})` : 'none';
    return [`text-shadow: ${shadow}`, `icon-shadow: ${shadow}`];
}

function highlightCss(scope, { radius, color, roundMenu, attention, shadow = 0 }) {
    const panel = `#panel.${scope}`;
    const select = (prefix, states) => states.map(state => `${prefix} ${state}`).join(',\n');
    const rule = (selector, lines) => `${selector} {\n${lines.map(line => `    ${line};\n`).join('')}}\n\n`;
    let css = rule(select(panel, HIGHLIGHT_STATES.concat(ATTENTION_STATES)), [`border-radius: ${radius}px`]);
    if (roundMenu)
        css += rule(select(panel, MENU_STATES), ['border-radius: 999px']);
    css += rule(select(`${panel}.vitrin-glass`, HIGHLIGHT_STATES),
        [`background-color: ${color}`, 'background-image: none', 'border-image: none', 'box-shadow: none']);
    if (attention)
        css += rule(select(panel, ATTENTION_STATES), ['background-gradient-direction: none', `background-color: ${attention}`]);
    css += rule(select(panel, ['.applet-cornerbar', '.applet-cornerbar-box:hover > .applet-cornerbar']),
        ['background-color: transparent', 'border-color: transparent']);
    css += rule(select(panel, ['.applet-cornerbar-box:hover']), [`background-color: ${color}`]);
    css += rule(select(`${panel}.vitrin-glass`, GLYPHS), glyphShadow(0, shadow));
    css += rule(select(`${panel}.vitrin-glass .vitrin-light`, GLYPHS), [`color: ${DARK_GLYPH}`, ...glyphShadow(255, shadow)]);
    return css;
}

const MENU_STATES_INNER = [
    '.appmenu-category-button:hover', '.appmenu-category-button-selected', '.appmenu-application-button-selected',
    '.appmenu-sidebar-button:hover', '.menu-favorites-button:hover', '.menu-category-button:hover',
    '.menu-category-button-selected', '.menu-application-button-selected', '.popup-menu-item:active',
    '.item-box:outlined', '.item-box:selected',
    '.calendar-day-base:hover', '.calendar-not-today:selected', '.calendar-event-button:hover',
    '.calendar-events-no-events-button:hover', '.calendar-today-home-button-enabled:hover',
    '.sound-button', '.sound-button:hover', '.sound-button:focus', '.sound-button:active',
    '.sound-player > StBoxLayout:first-child StButton:small:hover', '.sound-player > StBoxLayout:first-child StButton:small:active',
];
const MENU_SHAPES = ['.calendar-today', '.calendar-not-today', '.calendar-day-base', '.sound-player-overlay StButton'];
const MENU_PANES = ['.appmenu-sidebar', '.menu-favorites-box', '.popup-sub-menu', '.calendar', '.calendar-events-main-box',
    '.grouped-window-list-thumbnail-menu'];
const ARROWS = [['.calendar-change-month-back', 'left'], ['.calendar-change-month-forward', 'right']];

function menuPadding(radius) {
    return Math.ceil(radius / 2);
}

function menuCss(scope, { glass, radius, shadow, highlightColor, glyphShadow: glyph, assets }) {
    const menu = `.vitrin-menu.${scope}`;
    const inner = radius - menuPadding(radius);
    const select = (prefix, states) => states.map(state => `${prefix} ${state}`).join(',\n');
    const rule = (selector, lines) => `${selector} {\n${lines.map(line => `    ${line};\n`).join('')}}\n\n`;
    let css = rule(menu, [`border-radius: ${radius}px`, `box-shadow: 0 2px 12px rgba(0, 0, 0, ${shadow})`]);
    css += rule(`${menu} .popup-menu-content`, [`padding: ${menuPadding(radius)}px`]);
    css += rule(select(menu, MENU_STATES_INNER.concat(MENU_SHAPES, ['#appmenu-search-entry', '.appmenu-sidebar', '.calendar'])),
        [`border-radius: ${inner}px`]);
    css += rule(`${menu} .grouped-window-list-thumbnail-menu`, [`border-radius: ${radius}px`, `padding: ${menuPadding(radius)}px`]);
    css += rule(`${menu} .grouped-window-list-thumbnail-menu .item-box`, [`border-radius: ${inner}px`]);
    if (!glass)
        return css;
    const glassMenu = `${menu}.vitrin-menu-glass`;
    const light = `${glassMenu}.vitrin-light`;
    css += rule(glassMenu, ['background-color: transparent', 'background-image: none', 'background-gradient-direction: none',
                            'border-image: none']);
    css += rule(select(glassMenu, MENU_PANES), ['background-color: transparent', 'border-color: transparent', 'box-shadow: none']);
    css += rule(select(glassMenu, ['.sound-player-overlay']), ['border-color: transparent']);
    css += rule(`${glassMenu} #notification`, [`background-color: ${highlightColor}`, 'border-image: none', 'box-shadow: none',
                                               `border-radius: ${inner}px`]);
    for (const [tone, track, fill] of [[glassMenu, 'rgba(255, 255, 255, 0.25)', 'rgba(255, 255, 255, 0.9)'],
                                       [light, 'rgba(0, 0, 0, 0.15)', 'rgba(20, 20, 22, 0.75)']]) {
        css += rule(select(tone, ['.popup-slider-menu-item', '.slider']), [
            `-slider-background-color: ${track}`, `-slider-active-background-color: ${fill}`, '-slider-border-color: transparent',
            '-slider-active-border-color: transparent', `color: ${tone === light ? DARK_GLYPH : 'white'}`]);
    }
    if (assets) {
        for (const [selector, side] of ARROWS) {
            const mirrored = side === 'left' ? 'right' : 'left';
            css += rule(select(light, ['', ':hover', ':focus', ':active'].map(state => selector + state)),
                [`background-image: url("${assets}/arrow-${side}-dark.svg")`]);
            css += rule(select(light, ['', ':hover', ':focus', ':active'].map(state => `${selector}:rtl${state}`)),
                [`background-image: url("${assets}/arrow-${mirrored}-dark.svg")`]);
        }
    }
    css += rule(select(glassMenu, MENU_STATES_INNER), [`background-color: ${highlightColor}`, 'background-image: none',
                                                         'border-color: transparent', 'box-shadow: none']);
    css += rule(`${glassMenu} #appmenu-search-entry`, [`background-color: ${highlightColor}`, 'border-color: transparent', 'box-shadow: none']);
    const handle = state => ['vhandle', 'hhandle'].map(name => `${glassMenu}${state.light} StScrollBar StButton#${name}${state.pseudo}`).join(',\n');
    for (const [tone, alphas] of [['255, 255, 255', [0.35, 0.5, 0.65]], ['0, 0, 0', [0.25, 0.35, 0.45]]]) {
        const light = tone === '0, 0, 0' ? '.vitrin-light' : '';
        ['', ':hover', ':active'].forEach((pseudo, i) =>
            css += rule(handle({ light, pseudo }), [`background-color: rgba(${tone}, ${alphas[i]})`, 'border-radius: 999px']));
    }
    css += rule(`${glassMenu} StScrollBar StBin#trough`, ['background-color: transparent']);
    css += rule(`${glassMenu} .popup-separator-menu-item`, ['-gradient-start: rgba(255, 255, 255, 0)', '-gradient-end: rgba(255, 255, 255, 0.2)']);
    css += rule(`${glassMenu}.vitrin-light .popup-separator-menu-item`, ['-gradient-start: rgba(0, 0, 0, 0)', '-gradient-end: rgba(0, 0, 0, 0.18)']);
    css += rule(select(glassMenu, ['.appmenu-system-button-lock', '.appmenu-system-button-logout']),
        [`background-color: ${highlightColor}`, 'border-color: transparent']);
    css += rule(select(glassMenu, [...GLYPHS, 'StButton']), glyphShadow(0, glyph));
    css += rule(select(light, [...GLYPHS, 'StButton']), [`color: ${DARK_GLYPH}`, ...glyphShadow(255, glyph)]);
    css += rule(select(light, ['.calendar-other-month-day', '.calendar-week-number']), ['color: rgba(20, 20, 22, 0.4)']);
    css += rule(`${light} .appmenu-system-button-shutdown .vitrin-glyph`, ['color: white', 'icon-shadow: none']);
    return css;
}

function clampRect(x, y, width, height, area, inset) {
    return [
        Math.round(clamp(x, area.x + inset.x, Math.max(area.x + inset.x, area.x + area.width - inset.x - width))),
        Math.round(clamp(y, area.y + inset.y, Math.max(area.y + inset.y, area.y + area.height - inset.y - height))),
    ];
}

function slideEdge(position, monitor, panel, gap) {
    return [
        monitor.y + panel.height - gap,
        monitor.y + monitor.height - panel.height + gap,
        monitor.x + panel.width - gap,
        monitor.x + monitor.width - panel.width + gap,
    ][position];
}

function slideStart(position, rect, edge) {
    return [edge - (rect.y + rect.height), edge - rect.y, edge - (rect.x + rect.width), edge - rect.x][position];
}

function slideClip(position, rect, edge, offset) {
    const { width, height } = rect;
    const along = (start, size) => Math.min(Math.max(edge - start - offset, 0), size);
    switch (position) {
    case 0: {
        const top = along(rect.y, height);
        return [0, top, width, height - top];
    }
    case 1:
        return [0, 0, width, along(rect.y, height)];
    case 2: {
        const left = along(rect.x, width);
        return [left, 0, width - left, height];
    }
    default:
        return [0, 0, along(rect.x, width), height];
    }
}

const STYLE_KEYS = ['background', 'radius', 'blur', 'refraction', 'lens-width', 'fringe', 'highlight', 'frost', 'vibrancy',
    'shadow', 'adapt-glyphs', 'glyph-shadow', 'highlight-radius', 'highlight-color'];
const MENU_STYLE_KEYS = STYLE_KEYS.filter(key => key !== 'highlight-radius');

function camel(key) {
    return key.replace(/-./g, m => m[1].toUpperCase());
}

function styleFor(config, target) {
    const own = target === 'menu' && !config.menuFollow;
    return Object.fromEntries(STYLE_KEYS.map(key => [camel(key), config[camel(own ? `menu-${key}` : key)]]));
}

function glassUniforms(width, height, inset, style, scale) {
    return {
        width, height, scale,
        inset_x: inset.x,
        inset_y: inset.y,
        radius: style.radius * scale,
        bezel: style.lensWidth,
        lens: style.refraction,
        fringe: style.fringe,
        saturation: style.vibrancy,
        frost: style.frost,
        rim: style.highlight,
        shadow: style.shadow,
    };
}

module.exports = {
    barPadding, extraThickness, barBox, clampToContent, dodge, glassUniforms,
    highlightCss, luminance, isLight, sampleBands, samplePoints, isGlyphIcon, outside,
    STYLE_KEYS, MENU_STYLE_KEYS, camel, styleFor, menuPadding, menuCss, clampRect, slideEdge, slideStart, slideClip,
};
