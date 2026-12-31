const assert = require('node:assert/strict')
const { test } = require('node:test')
const {
  LIVENESS_SECURITY_THRESHOLD,
  calculateLivenessScore,
  validateLiveness,
} = require('../src/services/livenessDetector')

test('liveness threshold is configured at 0.80', () => {
  assert.equal(LIVENESS_SECURITY_THRESHOLD, 0.80)
})

test('calculateLivenessScore computes weighted score correctly', () => {
  // All perfect
  assert.equal(calculateLivenessScore({ movementScore: 1, colorConsistency: 1, textureScore: 1 }), 1.0)
  // Low movement (static print attack)
  const staticPrintScore = calculateLivenessScore({ movementScore: 0.1, colorConsistency: 0.8, textureScore: 0.7 })
  assert.ok(staticPrintScore < 0.80, 'Static print score should be below 0.80')
  // Clamping
  assert.equal(calculateLivenessScore({ movementScore: -1, colorConsistency: 2, textureScore: 0 }), 0.35)
})

test('validateLiveness accepts live human faces above threshold', () => {
  const result = validateLiveness({
    score: 0.92,
    movementScore: 0.90,
    colorConsistency: 0.95,
    textureScore: 0.88,
  })
  assert.equal(result.valid, true)
  assert.equal(result.score, 0.92)
  assert.equal(result.reason, undefined)
})

test('validateLiveness rejects spoofed frames below 0.80 threshold', () => {
  const result = validateLiveness({
    score: 0.65,
    movementScore: 0.20,
    colorConsistency: 0.70,
    textureScore: 0.60,
  })
  assert.equal(result.valid, false)
  assert.equal(result.score, 0.65)
  assert.ok(result.reason.includes('0.80'), 'Reason should mention the threshold')
})

test('validateLiveness rejects explicitly flagged spoof attacks', () => {
  const result = validateLiveness({
    score: 0.95,
    flagged: true,
    reason: 'Screen glare and moiré frequency detected',
  })
  assert.equal(result.valid, false)
  assert.equal(result.reason, 'Screen glare and moiré frequency detected')
})

test('validateLiveness rejects missing or malformed metadata', () => {
  assert.equal(validateLiveness(null).valid, false)
  assert.equal(validateLiveness(undefined).valid, false)
  assert.equal(validateLiveness('not-an-object').valid, false)
})

