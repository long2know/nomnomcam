import { Link } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { createThemedStyles } from "./appearance";
import type { VenueHitV1, VenuePointV1 } from "./generated/types.gen";
import { radius, space } from "./tokens";
import { Caption } from "./ui";

export function VenueAttribution() {
  return <Caption><Link href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</Link></Caption>;
}

export function VenuePins({ hits, capture }: { hits: VenueHitV1[]; capture?: VenuePointV1 }) {
  const styles = useStyles();
  const points = hits.flatMap((hit, i) => hit.publicPoint ? [{ ...hit.publicPoint, n: i + 1 }] : []);
  if (!points.length) return null;
  const coarse = (value: number) => Math.round(value * 1000) / 1000;
  const photo = capture && { latitude: coarse(capture.latitude), longitude: coarse(capture.longitude) };
  const extent = photo ? [...points, photo] : points;
  const lat = extent.map(p => p.latitude), lon = extent.map(p => p.longitude);
  const middle = (values: number[]) => (Math.min(...values) + Math.max(...values)) / 2;
  const centerY = middle(lat), centerX = middle(lon);
  const north = 111_195, east = north * Math.cos(centerY * Math.PI / 180);
  const span = 1.24 * Math.max(100, (Math.max(...lat) - Math.min(...lat)) * north, (Math.max(...lon) - Math.min(...lon)) * east);
  const bar = span / 4;
  const position = (p: VenuePointV1) => ({
    left: `${50 + (p.longitude - centerX) * east / span * 100}%` as const, top: `${50 - (p.latitude - centerY) * north / span * 100}%` as const,
  });
  return <View style={styles.group}>
    <View accessibilityRole="image" accessibilityLabel={`Local diagram of ${points.length} public venue pins, numbered as in the list.${photo ? " P marks the approximate photo area." : ""} North is up.`}
      style={styles.square}>
      {points.map(p => <View key={p.n} style={[styles.pin, position(p)]}><Text style={styles.number}>{p.n}</Text></View>)}
      {photo && <View testID="approximate-photo-marker" style={[styles.pin, styles.photo, position(photo)]}><Text style={styles.number}>P</Text></View>}
      <View style={styles.bar} />
    </View>
    <Caption>North up · Scale bar ≈ {bar >= 1000 ? `${(bar / 1000).toFixed(1)} km` : `${Math.round(bar)} m`}.
      {" "}Numbered circles are public venue points or approximate building centers. {photo ? "The dashed square P marks the approximate photo area." :
        "This typed-area search has no photo marker."} Pins may overlap. No streets or map tiles.</Caption>
  </View>;
}

const useStyles = createThemedStyles(color => StyleSheet.create({
  group: { gap: space.xs },
  square: { width: "100%", maxWidth: 280, aspectRatio: 1, backgroundColor: color.paper,
    borderRadius: radius.medium, borderWidth: 1, borderColor: color.fieldStroke },
  pin: { position: "absolute", transform: [{ translateX: -11 }, { translateY: -11 }],
    width: 22, height: 22, borderRadius: 11, backgroundColor: color.brandBackground2, borderWidth: 1,
    borderColor: color.brandForeground, alignItems: "center", justifyContent: "center" },
  photo: { borderRadius: 2, borderWidth: 2, borderStyle: "dashed", backgroundColor: color.neutralBackground1 },
  number: { color: color.brandForeground, fontSize: 12, fontWeight: "600" },
  bar: { position: "absolute", bottom: 4, left: 4, width: "25%", height: 4, borderColor: color.neutralForeground1,
    borderLeftWidth: 1, borderRightWidth: 1, borderBottomWidth: 1 },
}));
