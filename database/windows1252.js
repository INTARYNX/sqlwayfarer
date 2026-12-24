'use strict';

// === Windows-1252, both ways ===
//
// What the Windows programs of Western Europe call "ANSI". It is Latin-1 except for these 32 bytes. The
// TextDecoder of Node reads it as Latin-1 (a euro sign comes out as an invisible character), and
// nothing in Node writes it.
const HIGH = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
const BYTES = new Map([...HIGH].map((letter, i) => [letter, 0x80 + i]));

function decodeWindows1252(buffer) {
    return buffer.toString('latin1').replace(/[\x80-\x9f]/g, letter => HIGH[letter.charCodeAt(0) - 0x80]);
}

const byteOf = letter => {
    if (BYTES.has(letter)) return BYTES.get(letter);
    const code = letter.codePointAt(0);
    return code < 0x80 || (code >= 0xA0 && code <= 0xFF) ? code : null;
};

// Throws when a letter has no byte: writing a "?" for it would lose it.
function encodeWindows1252(text) {
    const letters = [...text];
    const lost = [...new Set(letters)].filter(letter => byteOf(letter) === null);
    if (lost.length > 0) throw new Error(`Windows-1252 cannot hold ${lost.slice(0, 5).join(' ')}: choose UTF-8 as the encoding, under the editor.`);
    return Buffer.from(letters.map(byteOf));
}

const fitsWindows1252 = text => [...text].every(letter => byteOf(letter) !== null);

function isUtf8(buffer) {
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(buffer);
        return true;
    } catch {
        return false;
    }
}

module.exports = { decodeWindows1252, encodeWindows1252, fitsWindows1252, isUtf8 };
