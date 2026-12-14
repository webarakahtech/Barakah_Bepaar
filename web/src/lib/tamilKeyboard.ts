/**
 * Unified Product Name helpers (English + Tamil) and in-app Tamil Keyboard / Tanglish transliteration.
 */

export const TAMIL_VOWELS = ['அ', 'ஆ', 'இ', 'ஈ', 'உ', 'ஊ', 'எ', 'ஏ', 'ஐ', 'ஒ', 'ஓ', 'ஔ', 'ஃ'] as const;

export const TAMIL_CONSONANTS = [
  'க', 'ங', 'ச', 'ஞ', 'ட', 'ண',
  'த', 'ந', 'ப', 'ம', 'ய', 'ர',
  'ல', 'வ', 'ழ', 'ள', 'ற', 'ன',
  'ஜ', 'ஷ', 'ஸ', 'ஹ', 'க்ஷ', 'ஸ்ரீ'
] as const;

export const TAMIL_VOWEL_SIGNS: { sign: string; label: string }[] = [
  { sign: '்', label: 'க்' },
  { sign: 'ா', label: 'கா' },
  { sign: 'ி', label: 'கி' },
  { sign: 'ீ', label: 'கீ' },
  { sign: 'ு', label: 'கு' },
  { sign: 'ூ', label: 'கூ' },
  { sign: 'ெ', label: 'கெ' },
  { sign: 'ே', label: 'கே' },
  { sign: 'ை', label: 'கை' },
  { sign: 'ொ', label: 'கொ' },
  { sign: 'ோ', label: 'கோ' },
  { sign: 'ௌ', label: 'கௌ' }
];

const VOWEL_SIGN_REGEX = /^[\u0BBE-\u0BCD\u0BD7]$/;
const TAMIL_CHAR_REGEX = /[\u0B80-\u0BFF]/;

/**
 * Formats a product's English + Tamil names into one unified display string.
 * Avoids duplicating Tamil text if `name` already contains it.
 */
export function formatUnifiedProductName(name?: string, tamilName?: string): string {
  const n = (name || '').trim();
  const t = (tamilName || '').trim();
  if (!n) return t;
  if (!t) return n;
  if (n === t || n.includes(t)) return n;
  return `${n} / ${t}`;
}

/**
 * Extracts Tamil script portions from a unified product name for legacy `tamilName` DB compatibility.
 */
export function extractTamilSegment(unifiedName: string): string {
  const raw = (unifiedName || '').trim();
  if (!raw) return '';
  if (raw.includes('/')) {
    const parts = raw.split('/').map(s => s.trim()).filter(Boolean);
    const tamilPart = parts.find(p => TAMIL_CHAR_REGEX.test(p));
    if (tamilPart) return tamilPart;
  }
  const matches = raw.match(/[\u0B80-\u0BFF\s0-9.]+/g);
  if (!matches) return '';
  const cleaned = matches.map(m => m.trim()).filter(m => TAMIL_CHAR_REGEX.test(m)).join(' ');
  return cleaned.trim();
}

/**
 * Inserts a Tamil key (or replaces a trailing vowel sign if another vowel sign is tapped) at cursor position.
 */
export function insertTamilKeyAtCursor(
  current: string,
  key: string,
  cursorPos?: number
): { value: string; nextCursor: number } {
  const pos = typeof cursorPos === 'number' && cursorPos >= 0 && cursorPos <= current.length
    ? cursorPos
    : current.length;
  const before = current.slice(0, pos);
  const after = current.slice(pos);

  if (VOWEL_SIGN_REGEX.test(key) && before.length > 0 && VOWEL_SIGN_REGEX.test(before[before.length - 1])) {
    const nextBefore = before.slice(0, -1) + key;
    return { value: nextBefore + after, nextCursor: nextBefore.length };
  }

  return {
    value: before + key + after,
    nextCursor: pos + key.length
  };
}

const COMMON_GROCERY_WORDS: Record<string, string> = {
  manjal: 'மஞ்சள்',
  thool: 'தூள்',
  paruppu: 'பருப்பு',
  tuvaram: 'துவரம்',
  thuvaram: 'துவரம்',
  ulundu: 'உளுந்து',
  kadalai: 'கடலை',
  arisi: 'அரிசி',
  ponni: 'பொன்னி',
  basmati: 'பாஸ்மதி',
  milagu: 'மிளகு',
  jeeragam: 'சீரகம்',
  seeragam: 'சீரகம்',
  venthiyam: 'வெந்தயம்',
  vendhayam: 'வெந்தயம்',
  dhaniya: 'தனியா',
  kothumalli: 'கொத்தமல்லி',
  sakkara: 'சர்க்கரை',
  sakkarai: 'சர்க்கரை',
  cheeni: 'சீனி',
  uppu: 'உப்பு',
  ennai: 'எண்ணெய்',
  ney: 'நெய்',
  nei: 'நெய்',
  puli: 'புளி',
  thengai: 'தேங்காய்',
  milagai: 'மிளகாய்',
  kundu: 'குண்டு',
  mavu: 'மாவு',
  gothumai: 'கோதுமை',
  rava: 'ரவா',
  ravai: 'ரவை',
  semiya: 'சேமியா',
  poha: 'அவல்',
  aval: 'அவல்',
  paal: 'பால்',
  thayir: 'தயிர்',
  vennai: 'வெண்ணெய்',
  kaththirikkai: 'கத்திரிக்காய்',
  thakkali: 'தக்காளி',
  vengayam: 'வெங்காயம்',
  urulaikizhangu: 'உருளைக்கிழங்கு',
  elakkai: 'ஏலக்காய்',
  krambu: 'கிராம்பு',
  pattai: 'பட்டை',
  sombu: 'சோம்பு',
  kadugu: 'கடுகு',
  perungayam: 'பெருங்காயம்',
  kadalaimavu: 'கடலைமாவு'
};

const VOWEL_MAP: [string, string, string][] = [
  ['aa', 'ஆ', 'ா'],
  ['ee', 'ஈ', 'ீ'],
  ['ii', 'ஈ', 'ீ'],
  ['oo', 'ஊ', 'ூ'],
  ['uu', 'ஊ', 'ூ'],
  ['ai', 'ஐ', 'ை'],
  ['au', 'ஔ', 'ௌ'],
  ['ow', 'ஔ', 'ௌ'],
  ['ae', 'ஏ', 'ே'],
  ['oa', 'ஓ', 'ோ'],
  ['A', 'ஆ', 'ா'],
  ['I', 'ஈ', 'ீ'],
  ['U', 'ஊ', 'ூ'],
  ['E', 'ஏ', 'ே'],
  ['O', 'ஓ', 'ோ'],
  ['a', 'அ', ''],
  ['i', 'இ', 'ி'],
  ['u', 'உ', 'ு'],
  ['e', 'எ', 'ெ'],
  ['o', 'ஒ', 'ொ']
];

const CONS_MAP: [string, string][] = [
  ['ksh', 'க்ஷ'],
  ['nj', 'ஞ'],
  ['ng', 'ங'],
  ['th', 'த'],
  ['dh', 'த'],
  ['ch', 'ச'],
  ['sh', 'ஷ'],
  ['zh', 'ழ'],
  ['k', 'க'],
  ['g', 'க'],
  ['c', 'ச'],
  ['s', 'ச'],
  ['j', 'ஜ'],
  ['t', 'ட'],
  ['d', 'ட'],
  ['N', 'ண'],
  ['n', 'ந'],
  ['p', 'ப'],
  ['b', 'ப'],
  ['m', 'ம'],
  ['y', 'ய'],
  ['r', 'ர'],
  ['R', 'ற'],
  ['l', 'ல'],
  ['L', 'ள'],
  ['v', 'வ'],
  ['w', 'வ'],
  ['z', 'ழ'],
  ['h', 'ஹ']
];

/**
 * Phonetic Tanglish -> Tamil helper for the in-app Tamil Keyboard quick-convert bar.
 */
export function transliterateTanglishToTamil(input: string): string {
  const words = (input || '').split(/(\s+)/);
  return words
    .map(token => {
      if (!token || /^\s+$/.test(token)) return token;
      const lower = token.toLowerCase();
      if (COMMON_GROCERY_WORDS[lower]) return COMMON_GROCERY_WORDS[lower];

      const findCons = (s: string) =>
        CONS_MAP.find(([pat]) => s.startsWith(pat)) ||
        CONS_MAP.find(([pat]) => pat === pat.toLowerCase() && s.toLowerCase().startsWith(pat));
      const findVowel = (s: string) =>
        VOWEL_MAP.find(([vPat]) => s.startsWith(vPat)) ||
        VOWEL_MAP.find(([vPat]) => vPat === vPat.toLowerCase() && s.toLowerCase().startsWith(vPat));

      let out = '';
      let i = 0;
      while (i < token.length) {
        const rest = token.slice(i);
        // Handle consonant + vowel (exact case first so 'R' -> 'ற' & 'L' -> 'ள')
        const cons = findCons(rest);
        if (cons) {
          const [cPat, cTamil] = cons;
          i += cPat.length;
          const afterCons = token.slice(i);
          const vow = findVowel(afterCons);
          if (vow) {
            out += cTamil + vow[2];
            i += vow[0].length;
          } else {
            out += cTamil + '்';
          }
          continue;
        }
        // Standalone vowel
        const vow = findVowel(rest);
        if (vow) {
          out += vow[1];
          i += vow[0].length;
          continue;
        }
        out += token[i];
        i += 1;
      }
      return out;
    })
    .join('');
}
