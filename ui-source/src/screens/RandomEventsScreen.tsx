import { useEffect } from "react";
import { useNavigate } from "react-router-dom";

import { RandomEventsPanel } from "@/components/events/RandomEventsPanel";
import { GameDayMasthead } from "@/design/GameDayMasthead";
import { GdPage } from "@/design/GdPage";
import "@/design/gameday.css";
import { eventsShownKey, rememberEventsShown } from "@/state/eventReveals";
import { onlineSession } from "@/state/online";
import { stepOf } from "@/state/reveal";
import { viewerTeamCode } from "@/state/selectors";
import { currentScreen } from "@/state/stageMachine";
import { useStore } from "@/state/store";

/** The random events of the latest checkpoint, on a screen of their own. */
export function RandomEventsScreen() {
  const s = useStore();
  const nav = useNavigate();
  const code = viewerTeamCode(s) ?? "";
  // being here is the one automatic showing
  const key = eventsShownKey(s, onlineSession()?.leagueId ?? null, code);
  useEffect(() => rememberEventsShown(key), [key]);
  return (
    <GdPage code={code} className="events-gd">
      <GameDayMasthead code={code} compact title={`${s.season} season`} heading="Random events" sub="What has happened to your team, and around the league." />
      <RandomEventsPanel onDone={() => nav(currentScreen(s.stage, stepOf(s, s.viewerGmId)).route)} />
    </GdPage>
  );
}
