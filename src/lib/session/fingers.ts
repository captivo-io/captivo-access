export interface Finger { id: number; x: number; y: number }
export interface Contact extends Finger { force: 0 | 1 }

/**
 * Fingers as the remote computer is told of them: a touch screen's contacts are
 * numbered from 0, while a browser's touch identifiers may be any number.
 */
export class Contacts {
  private slots: (Finger | null)[] = [];

  /** What changed since the last call, given all fingers now down. */
  update(down: Finger[]): Contact[] {
    const out: Contact[] = [];
    this.slots.forEach((f, slot) => {
      if (f && !down.some((d) => d.id === f.id)) { out.push({ id: slot, x: f.x, y: f.y, force: 0 }); this.slots[slot] = null; }
    });
    for (const d of down) {
      let slot = this.slots.findIndex((f) => f?.id === d.id);
      const was = slot >= 0 ? this.slots[slot] : null;
      if (was && was.x === d.x && was.y === d.y) continue;
      if (slot < 0) { slot = this.slots.findIndex((f) => f === null); if (slot < 0) slot = this.slots.length; }
      this.slots[slot] = { ...d };
      out.push({ id: slot, x: d.x, y: d.y, force: 1 });
    }
    return out;
  }
}
