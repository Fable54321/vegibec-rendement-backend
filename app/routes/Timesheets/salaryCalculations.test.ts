import assert from "node:assert/strict";
import test from "node:test";
import { adjustBankForSalaryChange } from "./salaryCalculations";

test("divides banked hours by a 1.2 salary increase", () => {
  assert.equal(adjustBankForSalaryChange(600, 20, 24), 500);
});

test("preserves the monetary value after a salary decrease", () => {
  assert.equal(adjustBankForSalaryChange(600, 24, 20), 720);
});

test("does not change the bank when salary is unchanged", () => {
  assert.equal(adjustBankForSalaryChange(600, 20, 20), 600);
});
