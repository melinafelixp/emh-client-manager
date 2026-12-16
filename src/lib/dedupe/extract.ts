import type { AsanaTask } from "@/lib/asana/types";
import { cleanClientName, extractDomain, normalizeState, type CleanOptions } from "./normalize";

/**
 * Pulls candidate client identity out of one historical Asana task without
 * storing the description or other free text. Only short, identity-related
 * values are kept, each with a note of where it came from (evidence).
 */

export interface ExtractedIdentity {
  name: string;
  rawName: string;
  domain?: string;
  city?: string;
  state?: string;
  street?: string;
  oem?: string;
  agencyHint?: string;
  existingSelectionOptionGid?: string;
  existingClientCode?: string;
  campaignMonth?: string; // YYYY-MM-01
}

export interface Evidence {
  field: keyof ExtractedIdentity;
  source: string; // e.g. "task name", "custom field: Dealership Name", "description: url"
  value: string;
}

export interface ExtractionRules {
  /** Custom field names (case-insensitive regex sources) that hold the client name. */
  nameFields: string[];
  websiteFields: string[];
  cityFields: string[];
  stateFields: string[];
  streetFields: string[];
  oemFields: string[];
  agencyFields: string[];
  clientCodeFields: string[];
  selectionFields: string[];
  campaignMonthFields: string[];
  /** Look in the description for a website URL only (never stored in full). */
  scanDescriptionForWebsite: boolean;
  clean?: CleanOptions;
}

export const DEFAULT_EXTRACTION_RULES: ExtractionRules = {
  nameFields: ["^official client name$", "^new client name$", "dealer(ship)? name", "^client name$", "^dealer$", "^dealership$", "^account( name)?$", "^business name$", "^client$"],
  websiteFields: ["website", "url", "^site$", "domain"],
  cityFields: ["city"],
  stateFields: ["^state$", "client state", "dealer state", "new client state"],
  streetFields: ["street", "address"],
  oemFields: ["^oem$", "^make$", "^brand$", "manufacturer"],
  agencyFields: ["^agency$", "agency partner"],
  clientCodeFields: ["^client code$"],
  selectionFields: ["^client selection"],
  campaignMonthFields: ["campaign month", "mail month", "drop month", "in-?home"],
  scanDescriptionForWebsite: true,
};

function matchField(name: string, patterns: string[]) {
  return patterns.some((p) => new RegExp(p, "i").test(name.trim()));
}

export function extractIdentity(task: AsanaTask, rules: ExtractionRules = DEFAULT_EXTRACTION_RULES): { identity: ExtractedIdentity; evidence: Evidence[] } {
  const evidence: Evidence[] = [];
  const id: Partial<ExtractedIdentity> = { rawName: task.name };

  let fieldName: string | undefined;
  for (const cf of task.custom_fields ?? []) {
    const value = (cf.display_value ?? cf.text_value ?? "").toString().trim();
    if (matchField(cf.name, rules.selectionFields) && cf.enum_value) {
      if (!/new client|not listed/i.test(cf.enum_value.name)) {
        id.existingSelectionOptionGid = cf.enum_value.gid;
        evidence.push({ field: "existingSelectionOptionGid", source: `custom field: ${cf.name}`, value: cf.enum_value.name });
      }
      continue;
    }
    if (!value) continue;
    if (!fieldName && matchField(cf.name, rules.nameFields)) {
      fieldName = value;
      evidence.push({ field: "name", source: `custom field: ${cf.name}`, value });
    } else if (!id.domain && matchField(cf.name, rules.websiteFields)) {
      const d = extractDomain(value);
      if (d) {
        id.domain = d;
        evidence.push({ field: "domain", source: `custom field: ${cf.name}`, value: d });
      }
    } else if (!id.city && matchField(cf.name, rules.cityFields)) {
      id.city = value;
      evidence.push({ field: "city", source: `custom field: ${cf.name}`, value });
    } else if (!id.state && matchField(cf.name, rules.stateFields)) {
      id.state = normalizeState(value) ?? value;
      evidence.push({ field: "state", source: `custom field: ${cf.name}`, value });
    } else if (!id.street && matchField(cf.name, rules.streetFields)) {
      id.street = value;
      evidence.push({ field: "street", source: `custom field: ${cf.name}`, value });
    } else if (!id.oem && matchField(cf.name, rules.oemFields)) {
      id.oem = value;
      evidence.push({ field: "oem", source: `custom field: ${cf.name}`, value });
    } else if (!id.agencyHint && matchField(cf.name, rules.agencyFields)) {
      id.agencyHint = value;
      evidence.push({ field: "agencyHint", source: `custom field: ${cf.name}`, value });
    } else if (!id.existingClientCode && matchField(cf.name, rules.clientCodeFields)) {
      id.existingClientCode = value;
      evidence.push({ field: "existingClientCode", source: `custom field: ${cf.name}`, value });
    } else if (!id.campaignMonth && matchField(cf.name, rules.campaignMonthFields) && cf.date_value?.date) {
      id.campaignMonth = cf.date_value.date.slice(0, 7) + "-01";
      evidence.push({ field: "campaignMonth", source: `custom field: ${cf.name}`, value: cf.date_value.date });
    }
  }

  const fromName = cleanClientName(task.name, rules.clean);
  if (fieldName) {
    id.name = cleanClientName(fieldName, rules.clean).cleaned;
  } else {
    id.name = fromName.cleaned;
    evidence.push({ field: "name", source: "task name", value: task.name });
    if (fromName.removed.length) evidence.push({ field: "rawName", source: "ignored parts of task name", value: fromName.removed.join(" | ") });
  }
  if (!id.campaignMonth && fromName.month?.year) {
    id.campaignMonth = `${fromName.month.year}-${String(fromName.month.month).padStart(2, "0")}-01`;
    evidence.push({ field: "campaignMonth", source: "task name", value: `${fromName.month.month}/${fromName.month.year}` });
  }

  if (!id.domain && rules.scanDescriptionForWebsite && task.notes) {
    const urls = task.notes.match(/\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|us|auto|cars|biz|co)\b/gi) ?? [];
    for (const u of urls) {
      const d = extractDomain(u);
      if (d && !/@/.test(u)) {
        id.domain = d;
        evidence.push({ field: "domain", source: "description: first website mentioned", value: d });
        break;
      }
    }
  }

  return { identity: id as ExtractedIdentity, evidence };
}
