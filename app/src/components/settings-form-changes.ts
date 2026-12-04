/**
 * R77-G: what a Settings save sends. Only the fields that differ from the
 * page's baseline (what it last loaded or saved) go, so a tab left open since
 * yesterday cannot put back yesterday's values of fields nobody touched in it.
 */

export type SettingsValues = Record<string, string | boolean | null>;

// POST /api/settings checks the button link against its type, so a change to
// either sends both.
const ONE_SETTING: ReadonlyArray<readonly string[]> = [["googleButtonType", "googleButtonUrl"]];

export function changedSettings(current: SettingsValues, baseline: SettingsValues): SettingsValues {
  const changed: SettingsValues = {};
  for (const key of Object.keys(current)) {
    if (current[key] !== baseline[key]) changed[key] = current[key];
  }
  for (const group of ONE_SETTING) {
    if (group.some((key) => key in changed)) {
      for (const key of group) {
        if (key in current) changed[key] = current[key];
      }
    }
  }
  return changed;
}
