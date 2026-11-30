import { blockLabel, useRadarPreview } from "../lib/liveRadar";
import { CHAIN_NAME } from "../chain";

/** The line under the Radar previews: live with the chain block it was read at, or labelled as a sample. */
export default function RadarCaption({ link = false }: { link?: boolean }) {
  const view = useRadarPreview();
  return (
    <p className="dashboard-caption">
      {view.live
        ? `EKO Radar · Live on ${CHAIN_NAME}${view.block !== null ? ` · block ${blockLabel(view.block)}` : ""}`
        : "EKO Radar · Sample snapshot"}
      {link && (
        <>
          {" "}
          <a href="/radar">Explore EKO's terminal ↗</a>
        </>
      )}
    </p>
  );
}
