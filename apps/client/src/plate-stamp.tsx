import { StyleSheet, View } from "react-native";

const pith = "#FFF4CB";

function Slice({ size, lime = false }: { size: number; lime?: boolean }) {
  return (
    <View style={[styles.slice, {
      width: size, height: size, padding: size * 0.055, borderWidth: size * 0.07,
      borderColor: lime ? "#388850" : "#FB7715",
    }]}>
      <View style={[styles.flesh, lime && styles.lime]}>
        {[-8, 38, 79, 127].map(angle => (
          <View key={angle} style={[styles.segment, { width: size * 0.036, transform: [{ rotate: `${angle}deg` }] }]} />
        ))}
        <View style={styles.heart} />
      </View>
    </View>
  );
}

export function PlateStamp({ large = false }: { large?: boolean }) {
  return (
    <View aria-hidden accessibilityElementsHidden pointerEvents="none" style={large ? styles.stillLife : styles.mark}>
      <View style={styles.orange}>
        <View style={styles.leaf} />
        <View style={[styles.leaf, styles.sprout]} />
        <Slice size={large ? 84 : 30} />
      </View>
      {large && (
        <View style={styles.wedge}>
          <Slice size={80} lime />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  mark: { width: 36, height: 38 },
  stillLife: { width: 144, height: 108 },
  orange: { position: "absolute", left: 0, bottom: 0, transform: [{ rotate: "-12deg" }] },
  leaf: {
    position: "absolute", width: "55%", height: "32%", top: "-17%", right: "-14%",
    borderTopLeftRadius: 64, borderBottomRightRadius: 64, backgroundColor: "#169967",
  },
  sprout: { width: "32%", right: "37%", top: "-22%", transform: [{ rotate: "75deg" }], backgroundColor: "#69B94D" },
  slice: { borderRadius: 64, backgroundColor: pith },
  flesh: { flex: 1, alignItems: "center", justifyContent: "center", borderRadius: 64, backgroundColor: "#F24D23" },
  lime: { backgroundColor: "#A6D74B" },
  segment: { position: "absolute", height: "100%", backgroundColor: pith },
  heart: { width: "15%", height: "15%", borderRadius: 10, backgroundColor: pith },
  wedge: { position: "absolute", bottom: 0, right: 0, height: 40, overflow: "hidden", justifyContent: "flex-end",
    transform: [{ rotate: "19deg" }] },
});
