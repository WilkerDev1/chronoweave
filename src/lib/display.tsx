import { createContext, useContext } from "react";
import type { DateTime } from "luxon";
import type { Settings } from "../../shared/contracts";
import { defaultSettings } from "../../shared/settings";
import { duration as classicDuration } from "../../shared/time";
export const DisplayContext = createContext<Settings>(defaultSettings);
export function useDisplay() {
  const settings = useContext(DisplayContext);
  return {
    settings,
    time: (d: DateTime) =>
      d.toFormat(settings.timeFormat === "24h" ? "HH:mm" : "h:mm a"),
    date: (d: DateTime) => d.toFormat(settings.dateFormat),
    duration: (ms: number, seconds = false) =>
      settings.durationFormat === "decimal"
        ? `${(Math.max(0, ms) / 3600000).toFixed(2)}h`
        : classicDuration(ms, seconds || settings.durationFormat === "clock"),
  };
}
