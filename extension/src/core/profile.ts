export const PROFILE_KEYS = [
  "full_name", "first_name", "last_name", "email", "phone", "city",
  "college", "degree", "graduation_year", "cgpa", "linkedin", "github",
] as const;

export type ProfileKey = typeof PROFILE_KEYS[number];
export type Profile = Partial<Record<ProfileKey, string>>;

/** Keep only supported, populated strings from local storage or editor input. */
export function normalizeProfile(input: unknown): Profile {
  const profile: Profile = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return profile;
  for (const key of PROFILE_KEYS) {
    if (!Object.hasOwn(input, key)) continue;
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) profile[key] = value.trim();
  }
  return profile;
}

export function profileKeys(profile: Profile): ProfileKey[] {
  const populated = normalizeProfile(profile);
  return PROFILE_KEYS.filter((key) => populated[key] !== undefined);
}

/** Resolve in one pass so inserted profile text cannot become another placeholder. */
export function resolveProfileValue(
  value: string,
  profile: Profile,
): { value: string; keys: ProfileKey[] } | null {
  const populated = normalizeProfile(profile);
  const keys: ProfileKey[] = [];
  let missing = false;
  const resolved = value.replace(/\{\{\s*profile\.([^{}]+)\}\}/g, (placeholder, name: string) => {
    const key = PROFILE_KEYS.find((candidate) => candidate === name.trim());
    if (!key || populated[key] === undefined) {
      missing = true;
      return placeholder;
    }
    if (!keys.includes(key)) keys.push(key);
    return populated[key];
  });
  return missing ? null : { value: resolved, keys };
}

export function profilePermissions(url: string, keys: ProfileKey[]): string[] {
  const origin = new URL(url).origin;
  return keys.map((key) => JSON.stringify([origin, key]));
}
