import { Slot } from "expo-router";
import { SiteFrame } from "../src/ui";

export default function RootLayout() {
  return <SiteFrame badge="Guest preview · Nothing is logged"><Slot /></SiteFrame>;
}
