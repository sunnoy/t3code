import { useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function TelemetrySettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  return (
    <SettingsRow {...setting("telemetry")} description={gt`Telemetry is off on this computer.`} />
  );
}
