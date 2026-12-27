import test from "node:test";
import assert from "node:assert/strict";
import { calculateFibonacciRetracementLevels } from "../drawing-engine.js";

test("Fibonacci retracement follows a rising swing from the high down", () => {
  const levels = calculateFibonacciRetracementLevels(100, 200);
  assert.equal(levels[0].price, 200);
  assert.equal(levels.find(x => x.level === 0.5).price, 150);
  assert.equal(levels.at(-1).price, 100);
});

test("Fibonacci retracement follows a falling swing from the low up", () => {
  const levels = calculateFibonacciRetracementLevels(200, 100);
  assert.equal(levels[0].price, 100);
  assert.equal(levels.find(x => x.level === 0.5).price, 150);
  assert.equal(levels.at(-1).price, 200);
});

test("Fibonacci retracement rejects invalid or flat anchors", () => {
  assert.deepEqual(calculateFibonacciRetracementLevels(100, 100), []);
  assert.deepEqual(calculateFibonacciRetracementLevels(NaN, 100), []);
});
