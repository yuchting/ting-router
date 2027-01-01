import type { DatabaseSync } from "node:sqlite";
import { isCallback, isClientId, isVendorId } from "./accounts/stored.ts";
import { SESSION_SOURCES } from "./inference/downstream-session.ts";
import { readDescriptors } from "./modifier-rules.ts";
import { digestOfText, isPackRef, PACK_PRESETS, sourceUrlOf } from "./prompt-pack-presets.ts";
import { packReference } from "./prompt-pack-rule.ts";
import { ACCOUNT_LIMITS } from "../shared/account-types.ts";
import { COMBO_LIMITS, isProfileName, MODIFIER_LIMITS, SESSION_LIMITS, type RuleDescriptor } from "../shared/combo-types.ts";
import { PRICE_LIMITS } from "../shared/pricing-types.ts";
import { isPackDescription, isPackSlug, isPackText, PACK_LIMITS, parseFilesManifestJson } from "../shared/prompt-pack-types.ts";
import { isModelAlias, isUpstreamModel, PROVIDER_LIMITS } from "../shared/provider-types.ts";
import { parseStoredVendorHeaders } from "./outbound-headers.ts";

/** The form that randomUUID() and the migration write, and the only one that the admin API creates. */
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function check(what: string, valid: () => boolean): void {
  let ok = false;
  try {
    ok = valid();
  } catch {
    // Parsers throw on invalid values.
  }
  if (!ok) throw new Error(`The database content is invalid: ${what}.`);
}

/**
 * What the application guarantees about models, Combos, profiles and sessions
 * beyond the SQL schema. It reads everything, so it runs when a database is
 * opened, upgraded, backed up or restored, and never for a request.
 *
 * Two things are valid although they look damaged: a candidate whose model was
 * removed, and a rule that this release does not have. No rule is run here.
 */
export function assertRoutingContent(db: DatabaseSync): void {
  const none = (sql: string, ...values: (string | number)[]) => db.prepare(`${sql} LIMIT 1`).get(...values) === undefined;
  const count = (table: string) => Number(db.prepare(`SELECT count(*) AS total FROM ${table}`).get()?.total);

  for (const { id } of db.prepare("SELECT id FROM provider_models").iterate()) check("model ID", () => UUID.test(String(id)));
  for (const row of db.prepare("SELECT id, name FROM provider_connections").iterate()) {
    check("connection ID", () => UUID.test(String(row.id)));
    check("connection name", () => {
      const name = String(row.name);
      return name.length >= 1 && name.length <= 80 && name === name.trim() && !/\p{Cc}/u.test(name);
    });
  }
  const connections = db.prepare("SELECT count(*) AS total, max(position) AS last FROM provider_connections GROUP BY provider_id");
  for (const { total, last } of connections.iterate()) check("provider connection positions", () => Number(total) >= 1 && Number(total) <= PROVIDER_LIMITS.connections && Number(last) === Number(total) - 1);
  check("connections of an account-backed provider", () => none("SELECT 1 FROM provider_accounts a JOIN provider_connections c ON c.provider_id = a.provider_id"));
  check("routing of an account-backed provider", () => none("SELECT 1 FROM provider_accounts a JOIN provider_routing r ON r.provider_id = a.provider_id"));

  check("number of Combos", () => count("combos") <= COMBO_LIMITS.combos);
  for (const { id, alias } of db.prepare("SELECT id, alias FROM combos").iterate()) {
    check("Combo ID", () => UUID.test(String(id)));
    check("Combo name", () => isModelAlias(alias));
  }
  check("public name used twice", () => none("SELECT 1 FROM combos JOIN provider_models USING (alias)"));
  const candidates = db.prepare("SELECT count(x.position) AS total, max(x.position) AS last FROM combos c LEFT JOIN combo_candidates x ON x.combo_id = c.id GROUP BY c.id");
  for (const { total, last } of candidates.iterate()) check("Combo candidates", () => Number(total) >= 1 && Number(total) <= COMBO_LIMITS.candidates && Number(last) === Number(total) - 1);
  for (const { model_id: id } of db.prepare("SELECT model_id FROM combo_candidates").iterate()) check("Combo candidate ID", () => UUID.test(String(id)));

  check("number of context modifier profiles", () => count("modifier_profiles") <= MODIFIER_LIMITS.profiles);
  for (const { id, name, strict_mcp_check: strictMcpCheck } of db.prepare("SELECT id, name, strict_mcp_check FROM modifier_profiles").iterate()) {
    check("context modifier profile ID", () => UUID.test(String(id)));
    check("context modifier profile name", () => isProfileName(String(name)));
    check("context modifier MCP check flag", () => strictMcpCheck === 0 || strictMcpCheck === 1);
  }
  // The schema makes them unique and at least 1, so the highest one shows whether any is missing.
  const revisions = db.prepare("SELECT count(r.revision) AS total, max(r.revision) AS last FROM modifier_profiles p LEFT JOIN modifier_revisions r ON r.profile_id = p.id GROUP BY p.id");
  for (const { total, last } of revisions.iterate()) check("context modifier revisions", () => Number(total) >= 1 && Number(total) <= MODIFIER_LIMITS.revisions && last === total);
  // The size first, so that nothing large is read or parsed.
  check("context modifier rules", () => none("SELECT 1 FROM modifier_revisions WHERE length(rules) > ?", MODIFIER_LIMITS.rulesBytes));
  const digests = new Map(db.prepare("SELECT p.slug, v.version, v.sha256 FROM prompt_pack_versions v JOIN prompt_packs p ON p.id = v.pack_id").all().map(({ slug, version, sha256 }) => [`${String(slug)}@${Number(version)}`, sha256]));
  for (const { rules } of db.prepare("SELECT rules FROM modifier_revisions").iterate()) {
    let descriptors: RuleDescriptor[] = [];
    check("context modifier rules", () => (descriptors = readDescriptors(JSON.parse(String(rules)))).length >= 0);
    for (const descriptor of descriptors) {
      check("reference to a prompt pack", () => {
        const reference = packReference(descriptor);
        return reference === null || digests.get(`${reference.pack}@${reference.version}`) === reference.sha256;
      });
    }
  }

  // Foreign keys already tie each session to a key, a Combo and a revision that exist.
  check("source of a session", () => none(`SELECT 1 FROM session_bindings WHERE source NOT IN (${SESSION_SOURCES.map(() => "?").join(", ")})`, ...SESSION_SOURCES));
  check("session of a revoked API key", () => none("SELECT 1 FROM session_bindings b JOIN api_keys k ON k.id = b.key_id WHERE k.status = 'revoked'"));
  check("number of sessions", () => count("session_bindings") <= SESSION_LIMITS.total && none("SELECT 1 FROM session_bindings GROUP BY key_id HAVING count(*) > ?", SESSION_LIMITS.perKey));
}

/** Prompt packs beyond the SQL schema. The text of each version has to be the one that its digest names. */
export function assertPackContent(db: DatabaseSync): void {
  check("number of prompt packs", () => Number(db.prepare("SELECT count(*) AS total FROM prompt_packs").get()?.total) <= PACK_LIMITS.packs);
  for (const row of db.prepare("SELECT * FROM prompt_packs").iterate()) {
    check("prompt pack ID", () => UUID.test(String(row.id)));
    check("prompt pack slug", () => isPackSlug(row.slug));
    check("prompt pack name", () => isProfileName(String(row.name)));
    const preset = PACK_PRESETS.find(({ slug }) => slug === row.slug);
    check("source of a prompt pack", () => (preset ? row.id === preset.id && row.source_url === sourceUrlOf(preset) && row.source_path === preset.path : row.source_kind === "custom"));
  }
  const versions = db.prepare("SELECT p.active_version, count(v.version) AS total, max(v.version) AS last FROM prompt_packs p LEFT JOIN prompt_pack_versions v ON v.pack_id = p.id GROUP BY p.id");
  for (const { active_version: active, total, last } of versions.iterate()) check("prompt pack versions", () => Number(total) >= 1 && Number(total) <= PACK_LIMITS.versions && last === total && Number(active) <= Number(total));
  for (const { slug, upstream_ref: ref, sha256, content, description, files_manifest: filesManifest } of db.prepare("SELECT p.slug, v.upstream_ref, v.sha256, v.content, v.description, v.files_manifest FROM prompt_pack_versions v JOIN prompt_packs p ON p.id = v.pack_id").iterate()) {
    const seed = PACK_PRESETS.find((preset) => preset.slug === slug)?.seed;
    check("prompt pack version", () => isPackText(content) && digestOfText(content) === sha256 && (seed ? isPackRef(ref) && (ref !== seed.ref || sha256 === seed.sha256) : ref === null));
    check("prompt pack description", () => description === null || isPackDescription(description));
    check("prompt pack files manifest", () => filesManifest === null || parseFilesManifestJson(filesManifest).length > 0);
  }
}

/** Prices beyond the SQL schema, which already limits every rate. */
export function assertPriceContent(db: DatabaseSync): void {
  check("number of prices", () => Number(db.prepare("SELECT count(*) AS total FROM price_templates").get()?.total) <= PRICE_LIMITS.templates);
  for (const { id, model } of db.prepare("SELECT id, model FROM price_templates").iterate()) {
    check("price ID", () => UUID.test(String(id)));
    check("model name of a price", () => isUpstreamModel(String(model)));
  }
  const versions = db.prepare("SELECT count(v.version) AS total, max(v.version) AS last FROM price_templates t LEFT JOIN price_versions v ON v.template_id = t.id GROUP BY t.id");
  for (const { total, last } of versions.iterate()) check("price versions", () => Number(total) >= 1 && Number(total) <= PRICE_LIMITS.versions && last === total);
  for (const { id } of db.prepare("SELECT id FROM price_versions").iterate()) check("price version ID", () => UUID.test(String(id)));
}

/**
 * Accounts beyond the SQL schema. A vendor that this release does not have is
 * valid: the account is then shown, but not used. So is an unknown problem code.
 */
export function assertAccountContent(db: DatabaseSync): void {
  for (const { vendor, client_id: clientId, callback } of db.prepare("SELECT vendor, client_id, callback FROM vendor_apps").iterate()) {
    check("registered application", () => isVendorId(vendor) && isClientId(clientId) && isCallback(callback));
  }
  check("number of accounts", () => Number(db.prepare("SELECT count(*) AS total FROM accounts").get()?.total) <= ACCOUNT_LIMITS.accounts);
  for (const row of db.prepare("SELECT id, vendor, label, client_id, callback, subject, identity, generation FROM accounts").iterate()) {
    check("account ID", () => UUID.test(String(row.id)));
    check("generation of an account", () => row.generation === null || UUID.test(String(row.generation)));
    check("vendor of an account", () => isVendorId(row.vendor) && isClientId(row.client_id) && (row.callback === null || isCallback(row.callback)));
    check("name of an account", () => [row.label, row.identity ?? "-", row.subject ?? "-"].every((text) => String(text).length >= 1 && String(text).length <= 1_024 && !/\p{Cc}/u.test(String(text))));
  }
  // The provider of an account has no credential of its own, so that none can be sent in place of the account's.
  check("credential of a provider that uses an account", () => db.prepare("SELECT 1 FROM provider_accounts a JOIN providers p ON p.id = a.provider_id WHERE p.secret IS NOT NULL OR p.headers IS NOT NULL LIMIT 1").get() === undefined);
  check("thinking compatibility of an account-backed provider", () => db.prepare("SELECT 1 FROM provider_accounts a JOIN providers p ON p.id = a.provider_id WHERE p.thinking_compat <> 0 LIMIT 1").get() === undefined);
  check("vendor headers size", () => db.prepare("SELECT 1 FROM vendor_headers WHERE length(headers) > 65536 LIMIT 1").get() === undefined);
  for (const { vendor, headers } of db.prepare("SELECT vendor, headers FROM vendor_headers").iterate()) {
    check("vendor headers", () => isVendorId(vendor) && parseStoredVendorHeaders(JSON.parse(String(headers)), String(vendor)) !== null);
  }
}
