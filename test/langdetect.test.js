import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLanguage } from '../shared/langdetect.js';

const top = (t) => detectLanguage(t)[0].detectedLanguage;

test('langdetect: non-text input is undetermined', () => {
  for (const v of [undefined, null, '', '   ', '12345 !!!', 0]) {
    assert.deepEqual(detectLanguage(v), [{ detectedLanguage: 'und', confidence: 0 }]);
  }
});

test('langdetect: scripts map to their language', () => {
  assert.equal(top('안녕하세요 반갑습니다'), 'ko');
  assert.equal(top('こんにちは、元気ですか'), 'ja');
  assert.equal(top('你好，你今天好吗'), 'zh');
  assert.equal(top('مرحبا كيف حالك'), 'ar');
  assert.equal(top('नमस्ते आप कैसे हैं'), 'hi');
  assert.equal(top('שלום מה שלומך'), 'he');
  assert.equal(top('สวัสดีครับ'), 'th');
  assert.equal(top('Привет, как дела'), 'ru');
  assert.equal(top('Привіт, як справи, їжак'), 'uk');
});

test('langdetect: Latin-script languages by common words and marks', () => {
  assert.equal(top('hey, what do you think of this'), 'en');
  assert.equal(top('hola, ¿cómo estás? nos vemos mañana'), 'es');
  assert.equal(top('bonjour, comment ça va, merci'), 'fr');
  assert.equal(top('hallo, wie geht es dir, danke'), 'de');
  assert.equal(top('Dzięki, do zobaczenia jutro'), 'pl');
});

test('langdetect: results are best-first, bounded, and confidence is sane', () => {
  const r = detectLanguage('hola, ¿cómo estás? nos vemos mañana');
  assert.ok(r.length >= 1 && r.length <= 3);
  assert.ok(r[0].confidence >= 0.7);
  for (let i = 1; i < r.length; i++) assert.ok(r[i].confidence <= 0.5);
});

test('langdetect: text with no known words is undetermined', () => {
  assert.equal(top('zxqv wvkj qqq'), 'und');
});

test('langdetect: only the first 2000 characters are considered', () => {
  assert.equal(top('x'.repeat(2000) + ' 안녕하세요 반갑습니다 안녕하세요 반갑습니다'), 'und');
});
