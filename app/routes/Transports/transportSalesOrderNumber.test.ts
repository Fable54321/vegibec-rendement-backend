import assert from "node:assert/strict";
import test from "node:test";

import {
  extractTransportSalesOrderNumber,
  findDuplicateTransportSalesOrderNumbers,
  normalizeTransportSalesOrderNumber,
} from "./transportSalesOrderNumber";

test("extracts only the sales-order number from its explicit label", () => {
  assert.equal(
    extractTransportSalesOrderNumber(
      "No bon de commande de vente\n214236\nVoyage\n14185",
    ),
    "214236",
  );
  assert.equal(extractTransportSalesOrderNumber("No Voyage\n14185"), null);
  assert.equal(extractTransportSalesOrderNumber("No de commande\n214236"), null);
});

test("normalizes sales-order numbers without treating labels as values", () => {
  assert.equal(normalizeTransportSalesOrderNumber(" 00214236 "), "00214236");
  assert.equal(
    normalizeTransportSalesOrderNumber("No bon de commande illisible"),
    null,
  );
});

test("detects duplicate sales orders in route-plan items", () => {
  assert.deepEqual(
    findDuplicateTransportSalesOrderNumbers([
      { recognized_sales_order_number: "214236" },
      { recognized_text: "No bon de commande de vente: 214236" },
      { recognized_voyage_number: "14185" },
    ]),
    ["214236"],
  );
});
