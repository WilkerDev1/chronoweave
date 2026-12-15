import type { Settings } from "./contracts";
export const defaultSettings: Settings = {
  workspaceName: "My workspace",
  defaultPage: "timer",
  timeFormat: "12h",
  dateFormat: "MM/dd/yyyy",
  durationFormat: "classic",
  keyboardShortcuts: true,
  plannedProjectColor: true,
  longTimerHours: 8,
  timezone: "America/Santo_Domingo",
  days: 5,
  zoom: 60,
  view: "split",
  weekStart: 1,
};
