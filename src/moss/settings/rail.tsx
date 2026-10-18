/**
 * The tab of Settings at the end of the rail of the rooms, while Settings
 * shows. It is the room in front: the pill of the rail stands on it.
 */
import { SetIcon } from './parts.tsx';

export function SettingsTab() {
  return (
    <>
      <span className="mset-rail-sep" aria-hidden />
      <button
        type="button"
        aria-current="page"
        className="mset-rail-tab"
        data-testid="tw-rail-settings"
      >
        <SetIcon name="sliders" size={14} />
        Settings
      </button>
    </>
  );
}
