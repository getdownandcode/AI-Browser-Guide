import { useEffect, useState } from "react";
import { PROFILE_KEYS, normalizeProfile, type Profile, type ProfileKey } from "../core/profile";

const LABELS: Record<ProfileKey, string> = {
  full_name: "Full name", first_name: "First name", last_name: "Last name",
  email: "Email", phone: "Phone", city: "City", college: "College", degree: "Degree",
  graduation_year: "Graduation year", cgpa: "CGPA", linkedin: "LinkedIn", github: "GitHub",
};

export function ProfileEditor() {
  const [profile, setProfile] = useState<Profile>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let live = true;
    void chrome.storage.local.get("profile").then((data) => {
      if (live) setProfile(normalizeProfile(data.profile));
    }).catch(() => {
      if (live) setMessage("Could not load profile. Reopen the panel to try again.");
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; };
  }, []);

  async function save() {
    setSaving(true);
    setMessage("");
    try {
      const normalized = normalizeProfile(profile);
      await chrome.storage.local.set({ profile: normalized });
      setProfile(normalized);
      setMessage("Profile saved on this device.");
    } catch {
      setMessage("Could not save profile. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="profile-editor">
      <h1>Saved form details</h1>
      <p className="profile-editor__note">
        Optional details for filling forms on this device. Leave fields blank to skip them.
        Use sample data only with free providers. Files are never stored.
      </p>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <fieldset disabled={loading || saving} className="profile-editor__fields">
          {PROFILE_KEYS.map((key) => (
            <label key={key} htmlFor={`profile-${key}`}>
              {LABELS[key]}
              <input
                id={`profile-${key}`}
                className="reply-input"
                type="text"
                autoComplete="off"
                value={profile[key] ?? ""}
                onChange={(event) => {
                  setProfile((current) => ({ ...current, [key]: event.target.value }));
                  setMessage("");
                }}
              />
            </label>
          ))}
          <button className="control-button" type="submit">
            {loading ? "Loading profile…" : saving ? "Saving…" : "Save profile"}
          </button>
        </fieldset>
      </form>
      <p className="profile-editor__note" role="status">{message}</p>
    </main>
  );
}
