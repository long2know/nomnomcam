import { Slot, useGlobalSearchParams, usePathname } from "expo-router";
import { isResourceId } from "../src/diary-routes";
import { SessionProvider, useSession } from "../src/session";
import { SiteFrame } from "../src/ui";

export default function RootLayout() {
  const path = usePathname();
  const { diary } = useGlobalSearchParams<{ diary?: string }>();
  const detail = path.startsWith("/meal/") && isResourceId(path.slice("/meal/".length));
  const connect = path === "/account" || detail || (path !== "/sample" && diary === "1");
  return <SessionProvider connect={connect}><Notebook /></SessionProvider>;
}

function Notebook() {
  const path = usePathname();
  const { session, privateEpoch } = useSession();
  const { diary } = useGlobalSearchParams<{ diary?: string }>();
  const signedIn = session.kind === "signedIn";
  const badge = signedIn && (path === "/account" || path.startsWith("/meal/") || diary === "1") && path !== "/sample"
    ? "Private notebook" : "Guest preview · Nothing is logged";
  return <SiteFrame badge={badge} diary={signedIn}><Slot key={privateEpoch} /></SiteFrame>;
}
