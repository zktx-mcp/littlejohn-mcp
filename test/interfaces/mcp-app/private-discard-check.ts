import Database from "better-sqlite3";
import {expect, vi} from "vitest";
import {PresentationCardApplication, type CardApplicationDependencies} from "../../../src/interfaces/mcp-app/card-application.js";

export const checkPrivateDiscard = async (dependencies: CardApplicationDependencies, path: string,
  kind: "signing" | "transaction", input: unknown, fault: "UPDATE" | "COMMIT"): Promise<void> => {
  const finalized: string[] = [];
  const cards = new PresentationCardApplication({...dependencies, admitReviewDiscard(source) {
    const admitted = dependencies.admitReviewDiscard(source);
    if (admitted.status !== "ready") return admitted;
    return {status: "ready", afterCommit() {admitted.afterCommit(); finalized.push(source.operationId);}};
  }});
  const raw = new Database(path, {readonly: true});
  try {
    const row = (cardId: string) => raw.prepare("SELECT record_json FROM presentation_card WHERE card_id = ?").pluck().get(cardId);
    const open = async (cardId: string) => (await cards.open({cardId, cardOpenRequestId: Buffer.alloc(32, 29).toString("base64url")})).presentation;
    const create = async () => (await cards.startDecision({kind, source: {kind: "new", input}}, dependencies.ownerSignal)).cardId;
    const a = await create();
    const first = await open(a);
    if (first.state.record?.kind !== kind) throw new Error("Expected a private decision.");
    const operationId = first.state.record.operationId;
    const b = (await cards.startDecision({kind, source: {kind: "existing", operationId}}, dependencies.ownerSignal)).cardId;
    const c = await create();
    const independent = await open(c);
    if (independent.state.record?.kind !== kind) throw new Error("Expected an independent decision.");
    const otherId = independent.state.record.operationId;
    expect(otherId).not.toBe(operationId);
    expect(a).not.toBe(b);
    expect(first.actions).toEqual(["confirm", "discard"]);
    expect(await open(b)).toMatchObject({actions: ["confirm", "discard"], state: {record: {operationId}}});
    expect(independent.actions).toEqual(["confirm", "discard"]);
    const source = dependencies.reviews.readPresentation(operationId);
    const other = dependencies.reviews.readPresentation(otherId);
    if (source.status !== "available") throw new Error("An actionable private Review is required.");
    const review = JSON.parse(new TextDecoder().decode(source.value.snapshot.resultBytes));
    expect(other.status).toBe("available");
    const before = [a,b,c].map(row);
    const prepare = Database.prototype.prepare;
    const exec = Database.prototype.exec;
    let updating = false;
    let faults = 0;
    const rejectWrite = () => {faults++; throw new Database.SqliteError("Synthetic card write failure", "SQLITE_FULL");};
    const update = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith("UPDATE presentation_card SET record_json = ? WHERE card_id = ? AND record_json = ?")) {
        updating = true;
        if (fault === "UPDATE") rejectWrite();
      }
      return prepare.call(this, sql);
    });
    const commit = vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql: string) {
      if (fault === "COMMIT" && updating && sql === "COMMIT") {
        // The UPDATE actually ran on the writer, but has not become durable.
        const uncommitted = prepare.call(this, "SELECT record_json FROM presentation_card WHERE card_id = ?").pluck().get(a);
        expect(JSON.parse(String(uncommitted))).toMatchObject({inputState: "input_closed", closeReason: "discarded"});
        expect(row(a)).toEqual(before[0]);
        rejectWrite();
      }
      return exec.call(this, sql);
    });
    try {
      await expect(cards.cancelDecision({cardId: a})).rejects.toMatchObject({failure: {error: {code: "runtime_state_unavailable"}}});
    } finally {commit.mockRestore(); update.mockRestore();}
    expect(faults).toBe(1);
    expect(finalized).toEqual([]);
    expect([a,b,c].map(row)).toEqual(before);
    expect(dependencies.reviews.readPresentation(operationId)).toEqual(source);
    expect(dependencies.reviews.readPresentation(otherId)).toEqual(other);
    for (const id of [a,b,c]) expect((await open(id)).actions).toEqual(["confirm", "discard"]);

    await cards.cancelDecision({cardId: a}); // Deliberately drop the successful response.
    expect(finalized).toEqual([operationId]);
    expect(JSON.parse(String(row(a)))).toMatchObject({inputState: "input_closed", closeReason: "discarded"});
    expect([b,c].map(row)).toEqual(before.slice(1));
    expect(dependencies.reviews.readPresentation(operationId)).toEqual({status: "unavailable", reason: "snapshot_missing"});
    expect((await cards.cancelDecision({cardId: a})).presentation.state.record).toMatchObject({closeReason: "discarded"});
    await expect(cards.action({cardId: b, cardOpenRequestId: Buffer.alloc(32, 29).toString("base64url")},
      {review, initiatedBy: "mcp_app"}, dependencies.ownerSignal)).rejects.toMatchObject({failure: {error: {code: "state_conflict"}}});
    expect((await open(b)).state.record).toMatchObject({closeReason: "invalidated"});
    expect((await open(c)).actions).toEqual(["confirm", "discard"]);
    expect(dependencies.reviews.readPresentation(otherId)).toEqual(other);
    expect(finalized).toEqual([operationId]);
  } finally {raw.close(); await cards.close();}
};
