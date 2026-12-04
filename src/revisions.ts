import { decodeRevision, isSha256Id, REVISIONS_PREFIX, revisionKey, type Revision } from './protocol';
import type { ObjectStore } from './s3';

export class RevisionGraph {
  private readonly ids = new Map<string, Revision>();
  private readonly headsByUnit = new Map<string, Map<string, Revision>>();

  static async load(store: ObjectStore, check: () => void): Promise<RevisionGraph> {
    check();
    const keys = await store.list(REVISIONS_PREFIX);
    const records = new Map<string, Revision>();
    for (const key of new Set(keys)) {
      check();
      const id = key.slice(REVISIONS_PREFIX.length, -'.json'.length);
      if (!isSha256Id(id) || key !== revisionKey(id)) throw new Error('Invalid revision object key');
      const bytes = await store.get(key);
      if (bytes === null) throw new Error(`Listed revision is missing: ${id}`);
      records.set(id, decodeRevision(bytes, id));
    }
    check();
    const children = new Map<string, string[]>();
    const parentCounts = new Map<string, number>();
    const roots: string[] = [];
    for (const revision of records.values()) {
      parentCounts.set(revision.id, revision.parents.length);
      if (revision.parents.length === 0) roots.push(revision.id);
      for (const id of revision.parents) {
        const parent = records.get(id);
        if (!parent) throw new Error(`Missing revision parent: ${id}`);
        if (parent.unit !== revision.unit) throw new Error('Revision parent belongs to a different unit');
        const list = children.get(id) ?? [];
        list.push(revision.id);
        children.set(id, list);
      }
    }
    const graph = new RevisionGraph();
    // Expand in topological order without recursive traversal of long histories.
    for (let index = 0; index < roots.length; index++) {
      const id = roots[index];
      graph.add(records.get(id)!);
      for (const child of children.get(id) ?? []) {
        const count = parentCounts.get(child)! - 1;
        parentCounts.set(child, count);
        if (count === 0) roots.push(child);
      }
    }
    if (roots.length !== records.size) throw new Error('Revision graph contains a cycle');
    return graph;
  }

  add(revision: Revision): void {
    if (this.ids.has(revision.id)) return;
    for (const id of revision.parents) this.require(id, revision.unit);
    this.ids.set(revision.id, revision);
    let heads = this.headsByUnit.get(revision.unit);
    if (!heads) this.headsByUnit.set(revision.unit, heads = new Map());
    for (const parent of revision.parents) heads.delete(parent);
    heads.set(revision.id, revision);
  }

  has(id: string): boolean { return this.ids.has(id); }

  require(id: string, unit?: string): Revision {
    const revision = this.ids.get(id);
    if (!revision) throw new Error(`Previously observed revision is missing: ${id}`);
    if (unit !== undefined && revision.unit !== unit) throw new Error('Saved revision belongs to a different unit');
    return revision;
  }

  units(): IterableIterator<string> { return this.headsByUnit.keys(); }
  heads(unit: string): Revision[] { return [...this.headsByUnit.get(unit)?.values() ?? []]; }
  knownHeads(): string[] { return [...this.headsByUnit.values()].flatMap((heads) => [...heads.keys()]).sort(); }
}
