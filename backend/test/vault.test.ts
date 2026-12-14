// Secure Store vault tests (P0-1): single-blob AES-256-GCM, HKDF derivation,
// AAD binding, tamper rejection, fail-closed behavior, no session-secret
// fallback, and username masking.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Vault } from "../src/vault.js";
import { Db } from "../src/db.js";
import { makeTempConfig } from "./helpers.js";

function makeDb() {
  const env = makeTempConfig({ vaultKey: "k".repeat(48) });
  const db = new Db(env.config);
  return { db, cleanup: env.cleanup };
}

test("roundtrip: encrypt then decrypt returns the same blob", () => {
  const { db, cleanup } = makeDb();
  try {
    const vault = new Vault("k".repeat(48), db);
    assert.equal(vault.available, true);
    const saved = vault.save({
      origin: "https://accounts.example.com",
      label: "Example",
      username: "alice@example.com",
      password: "correct horse battery staple",
      agentPolicy: "ask",
    });
    const row = vault.get(saved.id)!;
    assert.equal(row.origin, "https://accounts.example.com");
    assert.equal(row.username_masked, "a***@example.com");
    const secret = vault.reveal(row);
    assert.equal(secret.username, "alice@example.com");
    assert.equal(secret.password, "correct horse battery staple");
  } finally {
    cleanup();
  }
});

test("AAD tampering with id or origin fails to decrypt", () => {
  const { db, cleanup } = makeDb();
  try {
    const vault = new Vault("k".repeat(48), db);
    const saved = vault.save({
      origin: "https://a.example.com",
      label: "A",
      username: "u1",
      password: "p1",
      agentPolicy: "ask",
    });
    const row = vault.get(saved.id)!;
    // Swap ciphertext to another row's ciphertext: AAD binding must reject.
    const other = vault.save({
      origin: "https://b.example.com",
      label: "B",
      username: "u2",
      password: "p2",
      agentPolicy: "ask",
    });
    const rowB = vault.get(other.id)!;
    const forged = { ...rowB, id: row.id, origin: row.origin }; // replay A's id+origin over B's blob
    assert.throws(() => vault.decrypt(forged), /Unsupported state|decrypt|bad decrypt/i);
  } finally {
    cleanup();
  }
});

test("auth-tag tamper is rejected", () => {
  const { db, cleanup } = makeDb();
  try {
    const vault = new Vault("k".repeat(48), db);
    const saved = vault.save({
      origin: "https://a.example.com",
      label: "A",
      username: "u1",
      password: "p1",
      agentPolicy: "ask",
    });
    const row = vault.get(saved.id)!;
    const tag = Buffer.from(row.auth_tag);
    tag[0] = tag[0]! ^ 0xff;
    assert.throws(() => vault.decrypt({ ...row, auth_tag: tag }));
  } finally {
    cleanup();
  }
});

test("different key cannot decrypt (no session-secret fallback anywhere)", () => {
  const { db, cleanup } = makeDb();
  try {
    const vaultA = new Vault("A".repeat(48), db);
    const saved = vaultA.save({
      origin: "https://a.example.com",
      label: "A",
      username: "u1",
      password: "p1",
      agentPolicy: "ask",
    });
    const row = vaultA.get(saved.id)!;
    const vaultB = new Vault("B".repeat(48), db);
    assert.throws(() => vaultB.decrypt(row));
    // Session secret is never consulted: a vault built from it stays locked.
    const vaultFromSession = new Vault(undefined, db);
    assert.equal(vaultFromSession.available, false);
  } finally {
    cleanup();
  }
});

test("fail-closed: missing/short key disables saving but keeps one-time path explicit", () => {
  const { db, cleanup } = makeDb();
  try {
    const vault = new Vault(undefined, db);
    assert.equal(vault.available, false);
    assert.throws(() => vault.save({ origin: "https://x.com", label: "x", username: "u", password: "p", agentPolicy: "ask" }), /VAULT_UNAVAILABLE/);
    const short = new Vault("short", db);
    assert.equal(short.available, false);
  } finally {
    cleanup();
  }
});

test("each row uses a unique IV (no IV reuse across saves)", () => {
  const { db, cleanup } = makeDb();
  try {
    const vault = new Vault("k".repeat(48), db);
    const ids: string[] = [];
    const ivs = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const saved = vault.save({
        origin: "https://a.example.com",
        label: `cred-${i}`,
        username: `user${i}@example.com`,
        password: `pw-${i}`,
        agentPolicy: "ask",
      });
      ids.push(saved.id);
      ivs.add(Buffer.from(vault.get(saved.id)!.iv).toString("hex"));
    }
    assert.equal(ivs.size, ids.length);
  } finally {
    cleanup();
  }
});

test("HKDF derivation matches manual computation", () => {
  const { db, cleanup } = makeDb();
  try {
    const key = "k".repeat(48);
    const vault = new Vault(key, db);
    const manual = crypto.hkdfSync("sha256", Buffer.from(key, "utf8"), "muse-clone-secure-store-v1", "cred-key-v1", 32);
    const saved = vault.save({ origin: "https://a.example.com", label: "A", username: "u", password: "p", agentPolicy: "ask" });
    const row = vault.get(saved.id)!;
    // Direct decrypt with the manual key must succeed (same derivation).
    const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(manual), Buffer.from(row.iv));
    decipher.setAAD(Buffer.from(`${row.id}|${row.origin}|payload`, "utf8"));
    decipher.setAuthTag(Buffer.from(row.auth_tag));
    const plain = Buffer.concat([decipher.update(Buffer.from(row.payload_enc)), decipher.final()]).toString("utf8");
    assert.deepEqual(JSON.parse(plain), { username: "u", password: "p" });
  } finally {
    cleanup();
  }
});

test("update/delete credential metadata", () => {
  const { db, cleanup } = makeDb();
  try {
    const vault = new Vault("k".repeat(48), db);
    const saved = vault.save({ origin: "https://a.example.com", label: "A", username: "u", password: "p", agentPolicy: "ask" });
    const updated = vault.update(saved.id, { label: "A2", agentPolicy: "auto" })!;
    assert.equal(updated.label, "A2");
    assert.equal(updated.agent_policy, "auto");
    assert.equal(vault.delete(saved.id), true);
    assert.equal(vault.delete(saved.id), false);
  } finally {
    cleanup();
  }
});
