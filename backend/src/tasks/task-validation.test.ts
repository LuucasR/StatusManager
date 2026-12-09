import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addChecklistItemsSchema } from "./task-validation";

/**
 * POST /tasks/:id/checklist only ever appends. The schema is what guarantees a
 * caller cannot sneak an existing item in and have it treated as an edit.
 */
describe("addChecklistItemsSchema", () => {
  it("accepts new items and defaults their assignees to nobody", () => {
    const parsed = addChecklistItemsSchema.parse({ items: [{ text: "  Fix doors  " }, { text: "Lights", assigneeIds: [8] }] });
    assert.deepEqual(
      parsed.items.map((item) => [item.text, item.assigneeIds]),
      [
        ["Fix doors", []],
        ["Lights", [8]],
      ]
    );
  });

  it("refuses an empty list", () => {
    assert.equal(addChecklistItemsSchema.safeParse({ items: [] }).success, false);
  });

  it("refuses items that carry an id", () => {
    assert.equal(addChecklistItemsSchema.safeParse({ items: [{ id: 3, text: "Existing" }] }).success, false);
  });

  it("refuses blank text", () => {
    assert.equal(addChecklistItemsSchema.safeParse({ items: [{ text: "   " }] }).success, false);
  });
});
