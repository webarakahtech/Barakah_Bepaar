import { describe, expect, it } from 'vitest';
import {
  extractTamilSegment,
  formatUnifiedProductName,
  insertTamilKeyAtCursor,
  transliterateTanglishToTamil
} from '../tamilKeyboard';

describe('Unified Product Name & In-App Tamil Keyboard', () => {
  it('combines legacy English and Tamil names without duplicating', () => {
    expect(formatUnifiedProductName('MANJAL', 'மஞ்சள்')).toBe('MANJAL / மஞ்சள்');
    expect(formatUnifiedProductName('MANJAL / மஞ்சள்', 'மஞ்சள்')).toBe('MANJAL / மஞ்சள்');
    expect(formatUnifiedProductName('SUGAR 1KG', '')).toBe('SUGAR 1KG');
    expect(formatUnifiedProductName('', 'சர்க்கரை')).toBe('சர்க்கரை');
  });

  it('extracts Tamil segment from unified Product Name', () => {
    expect(extractTamilSegment('MANJAL / மஞ்சள்')).toBe('மஞ்சள்');
    expect(extractTamilSegment('CLINIC PLUS 80ML')).toBe('');
    expect(extractTamilSegment('மஞ்சள்')).toBe('மஞ்சள்');
  });

  it('joins consonants with vowel signs cleanly and swaps trailing vowel signs', () => {
    const step1 = insertTamilKeyAtCursor('', 'க');
    expect(step1.value).toBe('க');
    const step2 = insertTamilKeyAtCursor(step1.value, 'ா');
    expect(step2.value).toBe('கா');
    const step3 = insertTamilKeyAtCursor(step2.value, 'ி');
    expect(step3.value).toBe('கி');
  });

  it('converts common Tanglish words and syllables to Tamil script', () => {
    expect(transliterateTanglishToTamil('manjal')).toBe('மஞ்சள்');
    expect(transliterateTanglishToTamil('paruppu')).toBe('பருப்பு');
    expect(transliterateTanglishToTamil('kaapi')).toBe('காபி');
    expect(transliterateTanglishToTamil('Ra')).toBe('ற');
    expect(transliterateTanglishToTamil('La')).toBe('ள');
    expect(transliterateTanglishToTamil('THa')).toBe('த');
  });
});
