// Encrypted Secure Store (shared/BROWSER_CONTRACTS.md §3.1, P0-1):
//   * Dedicated MUSE_VAULT_KEY (>= 32 bytes). NO fallback to MUSE_SESSION_SECRET.
//   * Fail-closed: when the key is missing/invalid, vaultAvailable=false —
//     saving is disabled, one-time in-memory injection (save=false) remains.
//   * { username, password } serialized as ONE JSON blob, encrypted with a
//     unique 12-byte random IV per row, AES-256-GCM with
//     AAD = `${id}|${origin}|payload`, key derived via HKDF-SHA256
//     (salt="muse-clone-secure-store-v1", info="cred-key-v1").
//   * Plaintext password NEVER touches logs, SSE payloads, chat or the DB.

import crypto from "node:crypto";
import type { Db } from "./db.js";
import { nowIso, uuid } from "./db.js";

const HKDF_SALT = "muse-clone-secure-store-v1";
const HKDF_INFO = "cred-key-v1";

export interface CredentialSecret {
  username: string;
  password: string;
}

export interface SavedCredentialRow {
  id: string;
  origin: string;
  hostname: string;
  label: string;
  username_masked: string;
  payload_enc: Uint8Array;
  iv: Uint8Array;
  auth_tag: Uint8Array;
  key_version: number;
  agent_policy: string;
  created_at: string;
  updated_at: string;
}

export class Vault {
  readonly available: boolean;
  private readonly keyMaterial: Buffer | null = null;
  private readonly derivedKey: Buffer | null = null;

  constructor(
    vaultKey: string | undefined,
    private db: Db,
  ) {
    if (vaultKey && vaultKey.length >= 32) {
      this.available = true;
      this.keyMaterial = Buffer.from(vaultKey, "utf8");
      this.derivedKey = Buffer.from(crypto.hkdfSync("sha256", this.keyMaterial, HKDF_SALT, HKDF_INFO, 32));
    } else {
      this.available = false;
    }
  }

  get keyVersion(): number {
    return 1;
  }

  /** Encrypt the single { username, password } blob for a row. */
  encrypt(id: string, origin: string, secret: CredentialSecret): { iv: Buffer; ciphertext: Buffer; tag: Buffer } {
    if (!this.derivedKey) throw new Error("VAULT_UNAVAILABLE");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.derivedKey, iv);
    cipher.setAAD(Buffer.from(`${id}|${origin}|payload`, "utf8"));
    const plaintext = Buffer.from(JSON.stringify(secret), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { iv, ciphertext, tag: cipher.getAuthTag() };
  }

  /** Decrypt a row; verifies AAD binding (id|origin|payload). Throws on tamper. */
  decrypt(row: Pick<SavedCredentialRow, "id" | "origin" | "payload_enc" | "iv" | "auth_tag">): CredentialSecret {
    if (!this.derivedKey) throw new Error("VAULT_UNAVAILABLE");
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.derivedKey, Buffer.from(row.iv));
    decipher.setAAD(Buffer.from(`${row.id}|${row.origin}|payload`, "utf8"));
    decipher.setAuthTag(Buffer.from(row.auth_tag));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(row.payload_enc)), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8")) as CredentialSecret;
  }

  /** Mask username like `u***@example.com` — never the password. */
  static maskUsername(username: string): string {
    if (!username) return "";
    if (username.length <= 2) return `${username[0] ?? ""}***`;
    if (username.includes("@")) {
      const [user, domain] = username.split("@");
      return `${(user ?? "").slice(0, 1)}***@${domain ?? ""}`;
    }
    return `${username.slice(0, 1)}***${username.slice(-1)}`;
  }

  save(params: {
    origin: string;
    label: string;
    username: string;
    password: string;
    agentPolicy: "ask" | "auto";
  }): { id: string; createdAt: string } {
    if (!this.available || !this.derivedKey) {
      throw new Error("VAULT_UNAVAILABLE");
    }
    const id = uuid();
    const now = nowIso();
    const { iv, ciphertext, tag } = this.encrypt(id, params.origin, {
      username: params.username,
      password: params.password,
    });
    this.db.run(
      `INSERT INTO secure_credentials
         (id, origin, hostname, label, username_masked, payload_enc, iv, auth_tag, key_version, agent_policy, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      params.origin,
      safeHostname(params.origin),
      params.label.slice(0, 120) || safeHostname(params.origin),
      Vault.maskUsername(params.username),
      ciphertext,
      iv,
      tag,
      this.keyVersion,
      params.agentPolicy === "auto" ? "auto" : "ask",
      now,
      now,
    );
    this.db.signal("secure_credentials", { id, origin: params.origin, action: "create" });
    return { id, createdAt: now };
  }

  get(id: string): SavedCredentialRow | undefined {
    return this.db.get<SavedCredentialRow>("SELECT * FROM secure_credentials WHERE id = ?", id);
  }

  list(): SavedCredentialRow[] {
    return this.db.all<SavedCredentialRow>("SELECT * FROM secure_credentials ORDER BY created_at DESC");
  }

  update(
    id: string,
    patch: { label?: string; agentPolicy?: "ask" | "auto" },
  ): SavedCredentialRow | undefined {
    const row = this.get(id);
    if (!row) return undefined;
    const label = patch.label?.slice(0, 120) ?? row.label;
    const agentPolicy = patch.agentPolicy === "auto" || patch.agentPolicy === "ask" ? patch.agentPolicy : row.agent_policy;
    this.db.run(
      "UPDATE secure_credentials SET label = ?, agent_policy = ?, updated_at = ? WHERE id = ?",
      label,
      agentPolicy,
      nowIso(),
      id,
    );
    this.db.signal("secure_credentials", { id, action: "update" });
    return this.get(id);
  }

  delete(id: string): boolean {
    const row = this.get(id);
    if (!row) return false;
    this.db.run("DELETE FROM secure_credentials WHERE id = ?", id);
    this.db.signal("secure_credentials", { id, action: "delete" });
    return true;
  }

  /** One-time decryption for injection. Throws VAULT_UNAVAILABLE when locked. */
  reveal(row: SavedCredentialRow): CredentialSecret {
    return this.decrypt(row);
  }
}

function safeHostname(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return "";
  }
}

/** Convenience for routes: build the Vault from config (never logs the key). */
export function buildVault(vaultKey: string | undefined, db: Db): Vault {
  return new Vault(vaultKey, db);
}

export { uuid };
