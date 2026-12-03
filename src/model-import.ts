import { isDeepStrictEqual } from "node:util";
import type { ImportedModel } from "./import-cursor";
import { asObject, credentials, modelDraft, requestUrl, type Credentials, type Model, type ModelDraft } from "./models";

export interface ModelChange extends ImportedModel {
  previous?: Model;
}

// Old imports saved the resolved URL in the address field. Match that same
// request on re-import so profiles keep their ID, credentials and selection.
const profileKey = (model: ModelDraft) => JSON.stringify([
  model.protocol, new URL(requestUrl(model)).href, model.model, model.label,
]);

function sameModel(left: ModelDraft, right: ModelDraft): boolean {
  const comparable = (model: ModelDraft) => ({
    ...modelDraft(model), useFullUrl: model.useFullUrl !== false, parameters: model.parameters ?? {},
  });
  return isDeepStrictEqual(comparable(left), comparable(right));
}

function sameSecret(left: Credentials, right: Credentials | undefined) {
  return right !== undefined && isDeepStrictEqual(credentials(left), credentials(right));
}

export async function planModelImport(
  incoming: readonly ImportedModel[], existing: readonly Model[], savedSecret: (model: Model) => Promise<Credentials | undefined>,
) {
  const incomingGroups = Map.groupBy(incoming, item => profileKey(item.model));
  const existingGroups = Map.groupBy(existing, profileKey);
  const changes: ModelChange[] = [];
  let duplicates = 0;
  for (const [key, group] of incomingGroups) {
    const distinct: ImportedModel[] = [];
    for (const item of group) {
      if (distinct.some(other => sameModel(item.model, other.model) && isDeepStrictEqual(item.secret, other.secret))) {
        duplicates++;
      } else {
        distinct.push(item);
      }
    }
    const candidates = existingGroups.get(key) ?? [];
    const stored = distinct.some(item => item.secret !== undefined) ? await Promise.all(candidates.map(savedSecret)) : [];
    for (const item of distinct) {
      const secret = item.secret;
      const exact = candidates.some((candidate, i) => sameModel(item.model, candidate) &&
        (secret === undefined || sameSecret(secret, stored[i])));
      if (exact) {
        duplicates++;
        continue;
      }
      const matching = secret === undefined ? [] : candidates.filter((_, i) => sameSecret(secret, stored[i]));
      const uniqueSecret = secret !== undefined && matching.length === 1 &&
        distinct.filter(candidate => sameSecret(secret, candidate.secret)).length === 1;
      const previous = uniqueSecret ? matching[0]
        : distinct.length === 1 && candidates.length === 1 ? candidates[0] : undefined;
      changes.push({ ...item, previous, secret: uniqueSecret ? undefined : secret });
    }
  }
  return { changes, duplicates };
}

export function decodeProfiles(bytes: Uint8Array): ImportedModel[] {
  let data: Record<string, unknown>;
  try {
    data = asObject(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
  } catch {
    throw new Error("Choose a valid UTF-8 JSON profile export.");
  }
  if (data.format !== "prophet.models.v1" || !Array.isArray(data.models)) {
    throw new Error("Choose a valid Prophet profile export.");
  }
  return data.models.map(raw => ({ model: modelDraft(raw) }));
}

export function encodeProfiles(models: readonly ModelDraft[]): Buffer {
  return Buffer.from(JSON.stringify({ format: "prophet.models.v1", models: models.map(modelDraft) }, null, 2) + "\n");
}
