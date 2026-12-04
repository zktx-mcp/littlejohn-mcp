// The parent opens the same profile after an abrupt owner exit. Inject the
// write fault in this process's driver so no fault trigger survives in SQLite.
import Database from "better-sqlite3";
import {readFileSync, writeSync} from "node:fs";
import {ProductDatabase} from "../../dist/runtime/database.js";

const {path, point, record} = JSON.parse(readFileSync(0, "utf8"));
const database = await ProductDatabase.open(path, record.receivedAt);
const store = database.transactionLedgerStore();
const generation = store.acquireSendHold(record.account, "0");
if (point === "hash_rollback") {
  const prepare = Database.prototype.prepare;
  let faulted = false;
  Database.prototype.prepare = function(sql) {
    if (sql.startsWith("INSERT INTO transaction_ledger (")) {
      faulted = true;
      throw new Database.SqliteError("Fixture disk failure", "SQLITE_FULL");
    }
    return prepare.call(this, sql);
  };
  try { store.write(record, undefined, generation); } catch (error) { if (!faulted) throw error; }
  if (!faulted || store.revision(record.account) !== "0" || store.read(record.account, record.transactionHash) !== null) {
    throw new Error("Expected the original hash transaction to roll back.");
  }
}
writeSync(1, generation);
process.kill(process.pid, "SIGKILL");
