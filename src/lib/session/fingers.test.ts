import { expect, it } from "vitest";
import { Contacts } from "./fingers";

it("numbers fingers from 0, reuses a number once its finger is up, and tells only of changes", () => {
  const c = new Contacts();
  expect(c.update([{ id: 90, x: 1, y: 1 }])).toEqual([{ id: 0, x: 1, y: 1, force: 1 }]);
  expect(c.update([{ id: 90, x: 1, y: 1 }, { id: 17, x: 5, y: 5 }])).toEqual([{ id: 1, x: 5, y: 5, force: 1 }]);
  expect(c.update([{ id: 17, x: 6, y: 5 }])).toEqual([{ id: 0, x: 1, y: 1, force: 0 }, { id: 1, x: 6, y: 5, force: 1 }]);
  expect(c.update([{ id: 17, x: 6, y: 5 }, { id: 3, x: 0, y: 0 }])).toEqual([{ id: 0, x: 0, y: 0, force: 1 }]);
  expect(c.update([])).toEqual([{ id: 0, x: 0, y: 0, force: 0 }, { id: 1, x: 6, y: 5, force: 0 }]);
  expect(c.update([])).toEqual([]);
});
