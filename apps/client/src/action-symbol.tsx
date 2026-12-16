import { StyleSheet, View } from "react-native";
import { usePalette, type AppearancePreference } from "./appearance";

export type SymbolName = AppearancePreference | "photo" | "chat" | "manual";

export function ActionSymbol({ name, selected, disabled }: { name: SymbolName; selected?: boolean; disabled?: boolean }) {
  const color = usePalette();
  const theme = name === "system" || name === "light" || name === "dark";
  const activeInk = theme ? color.clay : color.foregroundOnAccent;
  const defaultInk = theme ? color.neutralForeground2 : color.brandForeground;
  const ink = disabled ? color.neutralForeground2 : selected ? activeInk : defaultInk;
  const fill = { backgroundColor: ink };
  const stroke = { borderColor: ink };
  return (
    <View aria-hidden accessibilityElementsHidden pointerEvents="none" style={styles.icon}>
      {name === "photo" && <View style={[styles.camera, stroke]}>
        <View style={[styles.flash, fill]} />
        <View style={[styles.lens, stroke]} />
      </View>}
      {name === "chat" && <View style={[styles.bubble, stroke]}>
        <View style={[styles.tail, fill]} />
        <View style={[styles.line, fill]} />
      </View>}
      {name === "manual" && <View style={[styles.page, stroke]}>
        <View style={[styles.line, fill]} />
        <View style={[styles.line, fill]} />
      </View>}
      {name === "system" && <View style={[styles.halfSun, stroke]}>
        <View style={[styles.half, fill]} />
      </View>}
      {name === "light" && <>
        {[0, 45, 90, 135].map(angle => <View key={angle} style={[styles.rays, stroke, { transform: [{ rotate: `${angle}deg` }] }]} />)}
        <View style={[styles.sun, fill]} />
      </>}
      {name === "dark" && <View style={[styles.moon, fill]}>
        <View style={[styles.crescent, { backgroundColor: selected ? color.neutralBackground1 : color.neutralBackground2 }]} />
      </View>}
    </View>
  );
}

const styles = StyleSheet.create({
  icon: { width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  camera: { width: 19, height: 14, borderWidth: 2, borderRadius: 4, alignItems: "center", justifyContent: "center", marginTop: 2 },
  flash: { position: "absolute", width: 9, height: 2, top: -4, borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  lens: { width: 8, height: 8, borderWidth: 2, borderRadius: 4 },
  bubble: { width: 18, height: 15, borderWidth: 2, borderRadius: 6, alignItems: "center", justifyContent: "center", marginBottom: 2 },
  tail: { position: "absolute", bottom: -4, left: 1, width: 2, height: 4, transform: [{ rotate: "32deg" }] },
  page: { width: 15, height: 18, borderWidth: 2, borderRadius: 3, alignItems: "center", justifyContent: "center", gap: 2 },
  line: { width: 7, height: 2, borderRadius: 1 },
  halfSun: { width: 18, height: 18, borderRadius: 9, borderWidth: 2, overflow: "hidden" },
  half: { height: "100%", width: "50%" },
  rays: { position: "absolute", height: 20, width: 2, borderTopWidth: 3, borderBottomWidth: 3 },
  sun: { width: 10, height: 10, borderRadius: 5 },
  moon: { width: 17, height: 17, borderRadius: 9, overflow: "hidden" },
  crescent: { width: 15, height: 15, borderRadius: 8, top: -3, left: 5 },
});
