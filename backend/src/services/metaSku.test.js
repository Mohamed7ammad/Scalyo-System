'use strict';

/* Meta campaign name → SKU (services/metaSku.js). Pure.
   Run: node --test src/services/metaSku.test.js (from backend/) */

const test   = require('node:test');
const assert = require('node:assert/strict');
const m = require('./metaSku');

const SKUS = ['CAP', 'DASH-CAM', 'HAIDIKO', 'MASTELA', 'SF3500-RETRO', 'S2-MAX', 'WHOOP', 'MG100'];

test('an owned SKU anywhere in the name → that product', () => {
  assert.deepEqual(m.classifyCampaign('كاميرا عربية - DASH-CAM - 1/12', SKUS), { kind: 'sku', sku: 'DASH-CAM' });
  assert.deepEqual(m.classifyCampaign('‏قبعة نمو الشعر - cap‏ - نسخة', SKUS), { kind: 'sku', sku: 'CAP' });
  assert.deepEqual(m.classifyCampaign('جهاز الألعاب - SF3500-Retro', SKUS), { kind: 'sku', sku: 'SF3500-RETRO' });
});

test('loose: a model code that starts exactly one owned SKU (SF3500 → SF3500-RETRO)', () => {
  assert.deepEqual(m.classifyCampaign('جهاز الألعاب المحمول - SF3500', SKUS), { kind: 'loose', sku: 'SF3500-RETRO' });
  /* plain words never match loosely: «dash» is not DASH-CAM */
  assert.equal(m.classifyCampaign('باندل داش كام ونضارة - dash-bundle', SKUS).kind, 'unassigned');
  /* two candidates → ambiguous → unassigned */
  assert.equal(m.looseSku('X - AB12', ['AB12-ONE', 'AB12-TWO']), null);
});

test('no owned SKU → unassigned on our own account, dropped on a shared one', () => {
  for (const name of ['حاجز ركنة - hagez', '‏جهاز فحص أعطال صفقة', 'سخان كهربائي محمول 2000 وات - Thermofan',
    'جهاز فحص أعطال - OBD2', 'كاميرا أطفال فورية - camera - تيست 28-11']) {
    assert.equal(m.classifyCampaign(name, SKUS).kind, 'unassigned', name);
    assert.equal(m.classifyCampaign(name, SKUS, { sharedAccount: true }).kind, 'dropped', name);
  }
  /* a foreign Safqa tag on a shared account stays out (the other tenant's) */
  assert.deepEqual(m.classifyCampaign('فرشة - صفقة-yQASPqV', SKUS, { sharedAccount: true }), { kind: 'dropped', sku: null, parsed: 'YQASPQV' });
});

test('an owned SKU still wins on a shared account', () => {
  assert.deepEqual(m.classifyCampaign('ساعة - WHOOP', SKUS, { sharedAccount: true }), { kind: 'sku', sku: 'WHOOP' });
});

test('extractSku keeps its old contract (overrides, SKU-/صفقة- tags)', () => {
  assert.equal(m.extractSku('جهاز البطن مصر - 11/4'), 'MASSAG');
  assert.equal(m.extractSku('مساج - SKU-MASSAG'), 'MASSAG');
  assert.equal(m.extractSku('فرشة التنظيف - صفقة-yQASPqV'), 'YQASPQV');
  assert.equal(m.extractSku('حملة عشوائية'), null);
});
