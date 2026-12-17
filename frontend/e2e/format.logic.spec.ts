/**
 * utils/format.ts — Türkçe yerelle biçimlendirme ve tanımsız değerlerin "—"
 * olarak gösterilmesi. (0 işlemde kazanma oranı %0 değil, tanımsız.)
 */
import { expect, test } from '@playwright/test';
import {
  formatCount,
  formatDateTime,
  formatInteger,
  formatMoney,
  formatNumber,
  formatPercent,
  formatPrice,
  signTone,
} from '../src/utils/format';

test('tanımsız, NaN ve sonsuz değerler "—"', () => {
  for (const v of [null, undefined, NaN, Infinity, -Infinity]) {
    expect(formatNumber(v)).toBe('—');
    expect(formatPercent(v)).toBe('—');
    expect(formatMoney(v, 'USD')).toBe('—');
    expect(formatInteger(v)).toBe('—');
    expect(formatPrice(v)).toBe('—');
    expect(formatCount(v, 'işlem')).toBe('—');
    expect(formatDateTime(v)).toBe('—');
  }
});

test('sayılar Türkçe ayırıcılarla', () => {
  expect(formatNumber(1234.5)).toBe('1.234,50');
  expect(formatInteger(12000)).toBe('12.000');
  expect(formatNumber(0)).toBe('0,00');
});

test('yüzde puanı: işaret önde, istenirse yön işareti', () => {
  expect(formatPercent(12.5)).toBe('%12,50');
  expect(formatPercent(12.5, { signed: true })).toBe('+%12,50');
  expect(formatPercent(-3.125, { signed: true })).toBe('-%3,13');
  expect(formatPercent(0, { signed: true })).toBe('%0,00');
  expect(formatPercent(55.55, { digits: 1 })).toBe('%55,6');
});

test('para birimi; geçersiz kodda düz sayıya düşer', () => {
  expect(formatMoney(10234.5, 'USD')).toBe('$10.234,50');
  expect(formatMoney(10, 'TRY')).toMatch(/10,00/);
  expect(formatMoney(10, null)).toBe('10,00');
  expect(formatMoney(10, 'XXXX')).toBe('10,00 XXXX');
});

test('fiyat büyüklüğe göre basamak alır', () => {
  expect(formatPrice(65000.123)).toBe('65.000,12');
  expect(formatPrice(0.05123)).toBe('0,0512');
  expect(formatPrice(0.00001234)).toBe('0,00001234');
});

test('sayı + isim: Türkçede isim tekil kalır, istenirse ayrı biçim', () => {
  expect(formatCount(1, 'işlem')).toBe('1 işlem');
  expect(formatCount(12, 'işlem')).toBe('12 işlem');
  expect(formatCount(1, { one: 'trade', other: 'trades' })).toBe('1 trade');
  expect(formatCount(1200, { one: 'trade', other: 'trades' })).toBe('1.200 trades');
});

test('yön tonu', () => {
  expect(signTone(2)).toBe('positive');
  expect(signTone(-1)).toBe('negative');
  expect(signTone(0)).toBe('neutral');
  expect(signTone(null)).toBe('neutral');
});
