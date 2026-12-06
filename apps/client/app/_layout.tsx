import { Slot, useGlobalSearchParams, usePathname } from "expo-router";
import { SessionProvider, useSession } from "../src/session";
import { SiteFrame } from "../src/ui";

export default function RootLayout() {
  const path = usePathname();
  const { diary } = useGlobalSearchParams<{ diary?: string }>();
  const connect = path === "/account" || (path !== "/sample" && diary === "1");
  return <SessionProvider connect={connect}><Notebook /></SessionProvider>;
}

function Notebook() {
  const path = usePathname();
  const { session, privateEpoch } = useSession();
  const badge = path === "/account" && session.kind === "signedIn" ? "Private account" : "Guest preview · Nothing is logged";
  return <SiteFrame badge={badge}><Slot key={privateEpoch} /></SiteFrame>;
}
