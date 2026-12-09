import { Link } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { createThemedStyles } from "./appearance";
import type { VenueHitV1 } from "./generated/types.gen";
import { radius, space } from "./tokens";
import { Caption } from "./ui";

export function VenueAttribution() {
  return <Caption><Link href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</Link></Caption>;
}

export function VenuePins({ hits }: { hits: VenueHitV1[] }) {
  const styles = useStyles();
  const points = hits.flatMap((hit, i) => hit.publicPoint ? [{ ...hit.publicPoint, n: i + 1 }] : []);
  if (!points.length) return null;
  const lat = points.map(p => p.latitude), lon = points.map(p => p.longitude);
  const middle = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
  const centerY = middle(lat), centerX = middle(lon);
  const north = 111_195, east = north * Math.cos(centerY * Math.PI / 180);
  const span = 1.24 * Math.max(100, (Math.max(...lat) - Math.min(...lat)) * north, (Math.max(...lon) - Math.min(...lon)) * east);
  const bar = span / 4;
  return <View style={styles.group}>
    <View accessibilityRole="image" accessibilityLabel={`Local diagram of ${points.length} public venue pins, numbered as in the list. North is up.`}
      style={styles.square}>
      {points.map(p => <View key={p.n} style={[styles.pin, {
        left: `${50 + (p.longitude - centerX) * east / span * 100}%`, top: `${50 - (p.latitude - centerY) * north / span * 100}%`,
      }]}><Text style={styles.number}>{p.n}</Text></View>)}
      <View style={styles.bar} />
    </View>
    <Caption>North up · Scale bar ≈ {bar >= 1000 ? `${(bar / 1000).toFixed(1)} km` : `${Math.round(bar)} m`}.
      {" "}Public venue points or approximate building centers only. Numbers match the list and may overlap. No streets, map tiles or photo marker.</Caption>
  </View>;
}

const useStyles = createThemedStyles(color => StyleSheet.create({
  group: { gap: space.xs },
  square: { width: "100%", maxWidth: 280, aspectRatio: 1, backgroundColor: color.paper,
    borderRadius: radius.medium, borderWidth: 1, borderColor: color.fieldStroke },
  pin: { position: "absolute", transform: [{ translateX: -11 }, { translateY: -11 }],
    width: 22, height: 22, borderRadius: 11, backgroundColor: color.brandBackground2, borderWidth: 1,
    borderColor: color.brandForeground, alignItems: "center", justifyContent: "center" },
  number: { color: color.brandForeground, fontSize: 12, fontWeight: "600" },
  bar: { position: "absolute", bottom: 4, left: 4, width: "25%", height: 4, borderColor: color.neutralForeground1,
    borderLeftWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 },
}));
