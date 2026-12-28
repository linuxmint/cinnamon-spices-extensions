// The rabbits' handwriting: a pixel font of their own, drawn below, so that their words look the same on every computer.
// Accents are added to the letters as needed. A text with characters that are not here is written with the system font.
const Clutter = imports.gi.Clutter;
const St = imports.gi.St;
const Extension = imports.ui.extension;
const use = f => (Extension.getCurrentExtension ? Extension.getCurrentExtension().imports[f] : require(`./${f}`)).api;
const { texture } = use('engine');

// Each block: a line with the characters, then their drawings, side by side. Lines 8 and 9 go below the baseline
const DRAWINGS = `
A     B     C     D     E    F    G     H     I   J    K     L    M     N     O     P     Q
.###. ####. .###. ####. #### #### .###. #...# ### ...# #...# #... #...# #...# .###. ####. .###.
#...# #...# #...# #...# #... #... #...# #...# .#. ...# #..#. #... ##.## ##..# #...# #...# #...#
#...# #...# #.... #...# #... #... #.... #...# .#. ...# #.#.. #... #.#.# #.#.# #...# #...# #...#
##### ####. #.... #...# ###. ###. #.### ##### .#. ...# ##... #... #.#.# #.#.# #...# ####. #...#
#...# #...# #.... #...# #... #... #...# #...# .#. ...# #.#.. #... #...# #..## #...# #.... #.#.#
#...# #...# #...# #...# #... #... #...# #...# .#. #..# #..#. #... #...# #..## #...# #.... #..#.
#...# ####. .###. ####. #### #... .###. #...# ### .##. #...# #### #...# #...# .###. #.... .##.#

R     S     T     U     V     W     X     Y     Z     0    1   2    3    4    5    6    7    8    9
####. .#### ##### #...# #...# #...# #...# #...# ##### .##. .#. .##. .##. #..# #### .##. #### .##. .##.
#...# #.... ..#.. #...# #...# #...# #...# #...# ....# #..# ##. #..# #..# #..# #... #... ...# #..# #..#
#...# #.... ..#.. #...# #...# #...# .#.#. .#.#. ...#. #..# .#. ...# ...# #..# ###. #... ...# #..# #..#
####. .###. ..#.. #...# #...# #.#.# ..#.. ..#.. ..#.. #..# .#. ..#. .##. #### ...# ###. ..#. .##. .###
#.#.. ....# ..#.. #...# .#.#. #.#.# .#.#. ..#.. .#... #..# .#. .#.. ...# ...# ...# #..# ..#. #..# ...#
#..#. ....# ..#.. #...# .#.#. ##.## #...# ..#.. #.... #..# .#. #... #..# ...# #..# #..# .#.. #..# ...#
#...# ####. ..#.. .###. ..#.. #...# #...# ..#.. ##### .##. ### #### .##. ...# .##. .##. .#.. .##. .##.

a    b    c    d    e    f   g    h    i j  k    l  m     n    o    p    q    r    s    t   u    v   w     x    y    z
.... #... .... ...# .... .## .... #... # .# #... #. ..... .... .... .... .... .... .... .#. .... ... ..... .... .... ....
.... #... .... ...# .... #.. .... #... . .. #... #. ..... .... .... .... .... .... .... .#. .... ... ..... .... .... ....
.##. ###. .### .### .##. ### .### ###. # .# #..# #. ####. ###. .##. ###. .### #.## .### ### #..# #.# #...# #..# #..# ####
...# #..# #... #..# #..# #.. #..# #..# # .# #.#. #. #.#.# #..# #..# #..# #..# ##.. #... .#. #..# #.# #.#.# #..# #..# ...#
.### #..# #... #..# #### #.. #..# #..# # .# ##.. #. #.#.# #..# #..# #..# #..# #... .##. .#. #..# #.# #.#.# .##. #..# .##.
#..# #..# #... #..# #... #.. #..# #..# # .# #.#. #. #.#.# #..# #..# #..# #..# #... ...# .#. #..# #.# #.#.# #..# #..# #...
.### ###. .### .### .### #.. .### #..# # .# #..# .# #.#.# #..# .##. ###. .### #... ###. ..# .### .#. .#.#. #..# .### ####
.... .... .... .... .... ... ...# .... . .# .... .. ..... .... .... #... ...# .... .... ... .... ... ..... .... ...# ....
.... .... .... .... .... ... .##. .... . #. .... .. ..... .... .... #... ...# .... .... ... .... ... ..... .... .##. ....

! " # $ % & ' ( ) * + , - . / : ; < = > ? @ [ \\ ] ^ _ \` { | } ~
# #.# .#.#. ..#.. ##..# .##.. # .# #. ... ..... .. ... . ..# . .. ... ... ... .##. .####. ## #.. ## .#. .... #. ..# # #.. ....
# #.# .#.#. .#### ##..# #..#. # #. .# #.# ..#.. .. ... . ..# . .. ..# ... #.. #..# #....# #. #.. .# #.# .... .# .#. # .#. ....
# ... ##### #.#.. ...#. #.#.. . #. .# .#. ..#.. .. ... . .#. # .# .#. ### .#. ...# #.##.# #. .#. .# ... .... .. .#. # .#. .#.#
# ... .#.#. .###. ..#.. .#... . #. .# #.# ##### .. ### . .#. . .. #.. ... ..# ..#. #.##.# #. .#. .# ... .... .. #.. # ..# #.#.
# ... ##### ..#.# .#... #.#.# . #. .# ... ..#.. .. ... . .#. . .. .#. ### .#. .#.. #.###. #. .#. .# ... .... .. .#. # .#. ....
. ... .#.#. ####. #..## #..#. . #. .# ... ..#.. .# ... . #.. # .# ..# ... #.. .... #..... #. ..# .# ... .... .. .#. # .#. ....
# ... .#.#. ..#.. #..## .##.# . .# #. ... ..... .# ... # #.. . .# ... ... ... .#.. .####. ## ..# ## ... .... .. ..# # #.. ....
. ... ..... ..... ..... ..... . .. .. ... ..... #. ... . ... . #. ... ... ... .... ...... .. ... .. ... #### .. ... . ... ....

\u00df \u00e6 \u00f8 \u0153 \u0142 \u0131 \u00c6 \u00d8 \u0141 \u0111 \u0110 \u00bf \u00a1 \u00ab \u00bb \u00b0 \u00b7
.##. ..... ..... ..... .#. . .#### .#### .#... ...#. .###. .#.. # ..... ..... .#. .
#..# ..... ..... ..... .#. . #.#.. #..## .#... ..### .#..# .... . ..... ..... #.# .
#.#. .##.. .##.# .#.#. .## # #.#.. #.#.# .##.. .###. .#..# .#.. # .#..# #..#. .#. .
#..# ..##. #..#. #.#.# .#. # ####. #.#.# ##... #..#. ###.# .#.. # #..#. .#..# ... #
#..# .#### #.##. #.### ##. # #.#.. ##..# .#... #..#. .#..# #... # .#..# #..#. ... .
#..# #.#.. .#..# #.#.. .#. # #.#.. ##..# .#... #..#. .#..# #..# # ..... ..... ... .
#.#. .#.## #.##. .#.## .#. # #.### ####. .#### .###. .###. .##. # ..... ..... ... .
`;
const ACCENTS = {
    // Unicode combining marks: grave, acute, circumflex, tilde, macron, breve, dot, diaeresis, ring, double acute, caron
    '\u0300': ['#.', '.#'],
    '\u0301': ['.#', '#.'],
    '\u0302': ['.#.', '#.#'],
    '\u0303': ['.#.#', '#.#.'],
    '\u0304': ['...', '###'],
    '\u0306': ['#.#', '.#.'],
    '\u0307': ['.', '#'],
    '\u0308': ['...', '#.#'],
    '\u030a': ['##', '##'],
    '\u030b': ['.#.#', '#.#.'],
    '\u030c': ['#.#', '.#.'],
};
const TAILS = { '\u0327': ['.#', '#.'], '\u0326': ['.#', '#.'], '\u0328': ['#.', '.#'] }; // below the letter: cedilla, comma and ogonek
const SAME = {
    '\u2018': "'",
    '\u2019': "'",
    '\u201c': '"',
    '\u201d': '"',
    '\u2013': '-',
    '\u2014': '-',
    '\u2026': '...',
    '\u00a0': ' ',
};
const ABOVE = 3;
const ROWS = ABOVE + 9; // room for accents, and the nine lines of the drawings

const letters = {};
for (const block of DRAWINGS.trim().split('\n\n')) {
    const [names, ...rows] = block.split('\n').map(line => line.split(/ +/));
    names.forEach((name, i) => {
        const wide = rows[0][i].length;
        letters[name] = Array.from({ length: ROWS }, (_, y) => (rows[y - ABOVE] || [])[i] || '.'.repeat(wide));
    });
}
letters[' '] = Array(ROWS).fill('..');

// places a mark over a drawing, centered, with its first line at y
function stamp(rows, mark, y) {
    const wide = Math.max(rows[0].length, mark[0].length);
    const middle = (row, side) =>
        row.padStart(row.length + Math.floor((wide - row.length) / 2), '.').padEnd(wide, side);
    const out = rows.map(row => middle(row, '.'));
    mark.forEach((row, i) => {
        out[y + i] = [...middle(row, '.')].map((c, x) => (c === '#' ? c : out[y + i][x])).join('');
    });
    return out;
}

// the drawing of a whole text, line by line, or null if it has characters that are not here
function write(text) {
    const glyphs = [];
    for (const c of text.replace(/[\u2013-\u2026\u00a0]/g, v => SAME[v] || v).normalize('NFD')) {
        const last = glyphs.length - 1;
        if (letters[c]) glyphs.push(letters[c]);
        else if (last >= 0 && ACCENTS[c]) {
            const base = glyphs[last] === letters.i ? letters['\u0131'] : glyphs[last];
            glyphs[last] = stamp(base, ACCENTS[c], base.findIndex(row => row.includes('#')) - 3);
        } else if (last >= 0 && TAILS[c]) glyphs[last] = stamp(glyphs[last], TAILS[c], ROWS - 2);
        else return null;
    }
    return Array.from({ length: ROWS }, (_, y) => glyphs.map(rows => rows[y]).join('.'));
}

const blank = row => !row.includes('#');

// An actor that shows words: actor.write(text) changes them, and the actor takes their size.
// dot: how thick the letters are (px), adjusted so that each pixel of theirs is a whole number of screen pixels when
// the actor is enlarged by `scale`. color. Optional: shadow, plate (color of the background), pad [x, y] and border
// (its color), measured in dots; line: always as tall as a whole line of text, whatever the letters
function sign({ dot, scale, color, shadow, plate, pad = [0, 0], border, line }) {
    const px = Math.max(2, Math.round(dot * scale));
    const size = px / scale; // on the screen, and before being enlarged
    const actor = new Clutter.Actor();
    const palette = { '#': color, s: shadow, p: plate, b: border };
    actor.set_content_scaling_filters(Clutter.ScalingFilter.NEAREST, Clutter.ScalingFilter.NEAREST);
    let label = null;
    actor.write = text => {
        if (text === actor.words) return;
        actor.words = text;
        if (label) {
            label.destroy();
            label = null;
        }
        let rows = write(text);
        if (!rows) {
            const st = px / global.ui_scale; // St enlarges the sizes in the style by itself
            label = new St.Label({
                text,
                style:
                    `font-size: ${Math.round(st * 7)}px; font-weight: bold; color: ${color}; padding: ${pad[1] * st}px ${pad[0] * st}px;` +
                    (plate ? `background-color: ${plate};` : '') +
                    (border ? `border: ${st}px solid ${border};` : '') +
                    (shadow ? `text-shadow: ${st}px ${st}px 0 ${shadow};` : ''),
            });
            label.set_scale(1 / scale, 1 / scale); // written in its final size, so that it stays sharp
            actor.set_content(null);
            actor.add_child(label);
            actor.set_size(
                Math.ceil(label.get_preferred_width(-1)[1] / scale),
                Math.ceil(label.get_preferred_height(-1)[1] / scale)
            );
            return;
        }
        // without accents above, that room is not needed; signs also drop the empty lines below
        while (rows.length > ROWS - ABOVE && blank(rows[0])) rows.shift();
        while (!line && blank(rows[rows.length - 1])) rows.pop();
        if (shadow) {
            rows = [...rows, ''].map(row => row.padEnd(rows[0].length, '.') + '.');
            rows = rows.map((row, y) =>
                [...row].map((c, x) => (c === '#' ? c : y && x && rows[y - 1][x - 1] === '#' ? 's' : c)).join('')
            );
        }
        if (plate) {
            const side = 'p'.repeat(pad[0]);
            const wide = rows[0].length + 2 * pad[0];
            const edge = Array(pad[1]).fill('p'.repeat(wide));
            rows = [...edge, ...rows.map(row => side + row.replace(/\./g, 'p') + side), ...edge];
            if (border) rows = ['b'.repeat(wide + 2), ...rows.map(row => `b${row}b`), 'b'.repeat(wide + 2)];
        }
        actor.set_content(texture(rows, palette, false));
        actor.set_size(rows[0].length * size, rows.length * size);
    };
    return actor;
}

var api = { sign, write };
