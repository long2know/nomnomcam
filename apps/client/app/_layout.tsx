import { Slot } from "expo-router";
import { SiteFrame } from "../src/ui";

export default function RootLayout() {
  return <SiteFrame><Slot /></SiteFrame>;
}
