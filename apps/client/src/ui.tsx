import { Link, usePathname, type Href } from "expo-router";
import Head from "expo-router/head";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { color, radius, space } from "./tokens";

type ActionProps = { children: string } & (
  | { href: Href; variant?: "primary" | "nav"; current?: boolean; onPress?: never }
  | { onPress: () => void; href?: never; variant?: never; current?: never }
);

export function Action({ children, href, onPress, variant = "primary", current }: ActionProps) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const primary = variant === "primary";
  // Expo Router's asChild slot merges style objects, not Pressable style callbacks.
  const actionStyle = StyleSheet.flatten([
    styles.action,
    primary ? styles.primary : styles.navLink,
    primary && hovered && styles.primaryHover,
    primary && pressed && styles.primaryPressed,
    !primary && (current || hovered || pressed) && styles.navHighlighted,
    focused && styles.focus,
  ]);
  const pressable = (
    <Pressable
      accessibilityRole={href ? "link" : "button"}
      aria-current={current ? "page" : undefined}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={actionStyle}
    >
      <Text style={[styles.actionText, primary ? styles.primaryText : styles.navText]}>{children}</Text>
    </Pressable>
  );
  return href ? <Link href={href} asChild>{pressable}</Link> : pressable;
}

const navigation = [
  { href: "/", label: "Today" },
  { href: "/add-meal", label: "Add Meal" },
  { href: "/history", label: "History" },
] as const;

export function SiteFrame({ children }: { children: ReactNode }) {
  const path = usePathname();
  const compact = useWindowDimensions().width < 560;

  return (
    <ScrollView style={styles.viewport}>
      <View role="banner" style={styles.banner}>
        <View style={[styles.bannerInner, compact && styles.compact]}>
          <Text style={styles.brand}>NomNomCam</Text>
          <View role="navigation" accessibilityLabel="Primary" style={styles.navigation}>
            {navigation.map(({ href, label }) => (
              <Action key={href} href={href} variant="nav" current={path === href}>{label}</Action>
            ))}
          </View>
        </View>
      </View>
      <View role="main" style={[styles.main, compact && styles.compact]}>{children}</View>
    </ScrollView>
  );
}

export function Page({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <View style={styles.page}>
      <Head><title>{`${title} | NomNomCam`}</title></Head>
      <View style={styles.intro}>
        <Heading level={1}>{title}</Heading>
        <Body>{description}</Body>
      </View>
      {children}
    </View>
  );
}

export function Heading({ level, children }: { level: 1 | 2 | 3; children: ReactNode }) {
  return <Text role="heading" aria-level={level} style={styles[`heading${level}`]}>{children}</Text>;
}

export function Body({ children }: { children: ReactNode }) {
  return <Text style={styles.body}>{children}</Text>;
}

export function Card({ children, testID }: { children: ReactNode; testID?: string }) {
  const compact = useWindowDimensions().width < 560;
  return <View style={[styles.card, compact && styles.compactCard]} testID={testID}>{children}</View>;
}

const frame = { width: "100%", maxWidth: 960, alignSelf: "center", paddingHorizontal: space.xl } as const;

const styles = StyleSheet.create({
  viewport: {
    flex: 1,
    backgroundColor: color.neutralBackground2,
  },
  banner: {
    backgroundColor: color.neutralBackground1,
    borderBottomWidth: 1,
    borderBottomColor: color.neutralStroke1,
  },
  bannerInner: {
    ...frame,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    rowGap: space.xs,
    columnGap: space.xl,
    paddingVertical: space.m,
  },
  brand: {
    color: color.neutralForeground1,
    fontSize: 20,
    fontWeight: "700",
    lineHeight: 28,
  },
  navigation: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  main: {
    ...frame,
    paddingTop: space.xxl,
    paddingBottom: space.xxl,
  },
  compact: {
    paddingHorizontal: space.l,
  },
  page: {
    gap: space.l,
  },
  intro: {
    gap: space.s,
    marginBottom: space.xs,
  },
  card: {
    gap: space.m,
    padding: space.xl,
    backgroundColor: color.neutralBackground1,
    borderWidth: 1,
    borderColor: color.neutralStroke1,
    borderRadius: radius.large,
  },
  compactCard: {
    padding: space.l,
  },
  heading1: {
    color: color.neutralForeground1,
    fontSize: 32,
    fontWeight: "600",
    lineHeight: 40,
  },
  heading2: {
    color: color.neutralForeground1,
    fontSize: 20,
    fontWeight: "600",
    lineHeight: 28,
  },
  heading3: {
    color: color.neutralForeground1,
    fontSize: 16,
    fontWeight: "600",
    lineHeight: 22,
  },
  body: {
    color: color.neutralForeground2,
    fontSize: 16,
    lineHeight: 24,
  },
  action: {
    alignSelf: "flex-start",
    justifyContent: "center",
    minHeight: 44,
    borderWidth: 2,
    borderColor: "transparent",
    borderRadius: radius.medium,
    paddingVertical: space.xs,
    paddingHorizontal: space.m,
  },
  actionText: {
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 20,
  },
  primary: {
    backgroundColor: color.brandBackground,
  },
  primaryHover: {
    backgroundColor: color.brandBackgroundHover,
  },
  primaryPressed: {
    backgroundColor: color.brandBackgroundPressed,
  },
  primaryText: {
    color: color.neutralBackground1,
  },
  navLink: {
    backgroundColor: color.neutralBackground1,
  },
  navHighlighted: {
    backgroundColor: color.brandBackground2,
  },
  navText: {
    color: color.brandForeground,
  },
  focus: {
    borderColor: color.focusStroke,
  },
});
