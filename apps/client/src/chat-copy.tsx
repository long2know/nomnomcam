import { useState } from "react";
import { Image, Pressable, StyleSheet } from "react-native";
import { createThemedStyles } from "./appearance";
import { radius } from "./tokens";

export type ChatCopyProps = { label: string; onPress: () => void };

export function ChatCopy({ label, onPress }: ChatCopyProps) {
  const styles = useStyles();
  const [focus, setFocus] = useState(false);
  return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
    onFocus={() => setFocus(true)} onBlur={() => setFocus(false)} style={({ pressed }) => [styles.button, pressed && styles.pressed, focus && styles.focus]}>
    <Image accessible={false} source={require("../assets/document-copy.png")} style={styles.icon} />
  </Pressable>;
}

const useStyles = createThemedStyles((color) => StyleSheet.create({
  button: { width: 44, height: 44, borderRadius: radius.medium, borderWidth: 2, borderColor: "transparent", alignItems: "center", justifyContent: "center" },
  icon: { width: 20, height: 20, tintColor: color.brandForeground },
  pressed: { backgroundColor: color.brandBackground2 },
  focus: { borderColor: color.focusStroke },
}));
