import { Link, usePathname, type Href } from "expo-router";
import Head from "expo-router/head";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { color, radius, space } from "./tokens";

type ActionProps = { children: string; label?: string; variant?: "primary" | "secondary" | "nav" | "danger" } & (
  | { href: Href; current?: boolean; onPress?: never; disabled?: never; selected?: never }
  | ({ selected?: boolean; href?: never; current?: never } & (
    | { onPress: () => void; disabled?: boolean }
    | { onPress?: never; disabled: true }
  ))
);

export function Action({ children, label, href, onPress, variant = "primary", current, disabled, selected }: ActionProps) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const primary = variant === "primary";
  const danger = variant === "danger";
  // Expo Router's asChild slot merges style objects, not Pressable style callbacks.
  const actionStyle = StyleSheet.flatten([
    styles.action,
    styles[variant],
    primary && hovered && styles.primaryHover,
    primary && pressed && styles.primaryPressed,
    danger && (hovered || pressed) && styles.dangerHover,
    !primary && !danger && (current || selected || hovered || pressed) && styles.selected,
    focused && styles.focus,
    disabled && styles.disabled,
  ]);
  const pressable = (
    <Pressable
      accessibilityRole={href ? "link" : "button"}
      accessibilityLabel={label}
      aria-current={current ? "page" : undefined}
      aria-pressed={selected}
      disabled={disabled}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={actionStyle}
    >
      <Text style={[styles.actionText, (primary || danger) && styles.onColorText, disabled && styles.disabledText]}>
        {children}
      </Text>
    </Pressable>
  );
  return href ? <Link href={href} asChild>{pressable}</Link> : pressable;
}

export const accountHref = "/account" as const;

export function focusInView(target: { focus: () => void } | null, block: "nearest" | "start" = "nearest") {
  if (!target) return;
  target.focus();
  if ("scrollIntoView" in target && typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block, inline: "nearest" });
  }
}

const navigation = [
  { href: "/", label: "Today" },
  { href: "/add-meal", label: "Add Meal" },
  { href: "/history", label: "History" },
] as const;

export function SiteFrame({ children, badge, diary = false }: { children: ReactNode; badge?: string; diary?: boolean }) {
  const path = usePathname();
  const compact = useWindowDimensions().width < 600;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);

  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [path]);

  return (
    <ScrollView ref={scroll} style={styles.viewport}>
      <View role="banner" style={styles.banner}>
        <View style={[styles.bannerInner, compact && styles.compact]}>
          <View style={styles.identity}>
            <View style={styles.mark} aria-hidden={true}>
              <View style={styles.markLine} />
              <View style={[styles.markLine, styles.markShortLine]} />
            </View>
            <Text style={styles.brand}>NomNomCam</Text>
          </View>
          <View role="navigation" accessibilityLabel="Primary" style={styles.navigation}>
            {navigation.map(({ href, label }) => (
              <Action key={href} href={diary ? { pathname: href, params: { diary: "1" } } : href} variant="nav" current={path === href}>{label}</Action>
            ))}
            <Action href={accountHref} variant="nav" current={path === accountHref}>Account</Action>
          </View>
        </View>
      </View>
      <View role="main" testID="notebook-frame" style={[styles.main, compact && styles.compact]}>{children}</View>
      {badge && (
        <View role="contentinfo" style={[styles.footer, compact && styles.compact]}>
          <View style={styles.footerRule}><Caption>{badge}</Caption></View>
        </View>
      )}
    </ScrollView>
  );
}

export function Page({ title, eyebrow, description, children }: {
  title: string; eyebrow?: string; description?: string; children: ReactNode;
}) {
  return (
    <View style={styles.page}>
      <Head><title>{`${title} | NomNomCam`}</title></Head>
      <View style={styles.intro}>
        {eyebrow && <Kicker>{eyebrow}</Kicker>}
        <Heading level={1}>{title}</Heading>
        {description && <Body>{description}</Body>}
      </View>
      {children}
    </View>
  );
}

export function Heading({ level, children, id }: { level: 1 | 2 | 3; children: ReactNode; id?: string }) {
  const compact = useWindowDimensions().width < 600;
  return (
    <Text nativeID={id} role="heading" aria-level={level} style={[styles[`heading${level}`], compact && level === 1 && styles.compactHeading]}>
      {children}
    </Text>
  );
}

export function Body({ children }: { children: ReactNode }) {
  return <Text style={styles.body}>{children}</Text>;
}

export function Caption({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "error" }) {
  return <Text style={[styles.caption, tone === "error" && styles.errorText]}>{children}</Text>;
}

export function Message({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <View role={error ? "alert" : "status"}>
      <Caption tone={error ? "error" : "neutral"}>{children}</Caption>
    </View>
  );
}

export function Kicker({ children }: { children: ReactNode }) {
  return <Text style={styles.kicker}>{children}</Text>;
}

export function Card({ children, testID, tone = "white" }: { children: ReactNode; testID?: string; tone?: "white" | "blue" }) {
  const compact = useWindowDimensions().width < 600;
  return <View style={[styles.card, tone === "blue" && styles.blueCard, compact && styles.compactCard]} testID={testID}>{children}</View>;
}

export function NotebookGrid({ summary, detail }: { summary: ReactNode; detail: ReactNode }) {
  const wide = useWindowDimensions().width >= 820;
  return (
    <View style={[styles.grid, wide && styles.gridWide]}>
      <View style={[styles.column, wide && styles.leftColumn]}>{summary}</View>
      <View style={[styles.column, wide && styles.rightColumn]}>{detail}</View>
    </View>
  );
}

export function ActionGroup({ children }: { children: ReactNode }) {
  return <View style={styles.actionGroup}>{children}</View>;
}

export function Callout({ heading, children, action }: { heading: string; children: ReactNode; action?: ReactNode }) {
  const wide = useWindowDimensions().width >= 680;
  return (
    <View style={[styles.callout, wide && styles.calloutWide]}>
      <View style={styles.calloutCopy}>
        <Heading level={2}>{heading}</Heading>
        <Body>{children}</Body>
      </View>
      {action}
    </View>
  );
}

const frame = { width: "100%", maxWidth: 1040, alignSelf: "center", paddingHorizontal: space.xl } as const;

const styles = StyleSheet.create({
  viewport: {
    flex: 1,
    backgroundColor: color.paper,
  },
  banner: {
    backgroundColor: color.neutralBackground1,
    borderBottomWidth: 1,
    borderBottomColor: color.subtleStroke,
  },
  bannerInner: {
    ...frame,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    rowGap: space.xs,
    columnGap: space.xxl,
    paddingVertical: space.s,
  },
  identity: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.s,
    minHeight: 44,
  },
  mark: {
    alignItems: "flex-start",
    justifyContent: "center",
    gap: 5,
    width: 30,
    height: 30,
    paddingLeft: 7,
    borderRadius: radius.medium,
    backgroundColor: color.brandBackground2,
  },
  markLine: {
    width: 16,
    height: 2,
    borderRadius: 2,
    backgroundColor: color.brandForeground,
  },
  markShortLine: {
    width: 10,
  },
  brand: {
    color: color.neutralForeground1,
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: -0.5,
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
  },
  footer: {
    ...frame,
    paddingTop: space.xxl,
    paddingBottom: space.xxl,
  },
  footerRule: {
    paddingTop: space.m,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
  },
  compact: {
    paddingHorizontal: space.l,
  },
  page: {
    gap: space.xl,
  },
  intro: {
    gap: space.s,
    maxWidth: 640,
  },
  card: {
    gap: space.m,
    padding: space.xl,
    backgroundColor: color.neutralBackground1,
    borderWidth: 1,
    borderColor: color.subtleStroke,
    borderRadius: radius.large,
  },
  compactCard: {
    padding: space.l,
  },
  blueCard: {
    backgroundColor: color.brandBackground2,
    borderColor: "transparent",
  },
  grid: {
    gap: space.l,
  },
  gridWide: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.xl,
  },
  column: {
    gap: space.l,
    minWidth: 0,
  },
  leftColumn: { flex: 2 },
  rightColumn: { flex: 3 },
  actionGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.s,
  },
  callout: {
    flexDirection: "column",
    gap: space.m,
    justifyContent: "space-between",
    backgroundColor: color.brandBackground2,
    padding: space.l,
    borderRadius: radius.large,
  },
  calloutWide: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: space.xl,
  },
  calloutCopy: {
    flexShrink: 1,
    gap: space.xs,
  },
  heading1: {
    color: color.neutralForeground1,
    fontSize: 32,
    fontWeight: "600",
    lineHeight: 40,
    letterSpacing: -0.75,
  },
  compactHeading: {
    fontSize: 28,
    lineHeight: 36,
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
  caption: {
    color: color.neutralForeground2,
    fontSize: 14,
    lineHeight: 20,
  },
  errorText: {
    color: color.dangerBackground,
  },
  kicker: {
    color: color.brandForeground,
    fontSize: 13,
    lineHeight: 20,
    fontWeight: "700",
    letterSpacing: 1.15,
    textTransform: "uppercase",
  },
  action: {
    alignSelf: "flex-start",
    justifyContent: "center",
    minHeight: 44,
    minWidth: 44,
    maxWidth: "100%",
    borderWidth: 2,
    borderColor: "transparent",
    borderRadius: radius.medium,
    paddingVertical: space.xs,
    paddingHorizontal: space.m,
  },
  actionText: {
    color: color.brandForeground,
    fontSize: 14,
    fontWeight: "600",
    lineHeight: 20,
    textAlign: "center",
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
  danger: {
    backgroundColor: color.dangerBackground,
  },
  dangerHover: {
    backgroundColor: color.dangerBackgroundHover,
  },
  onColorText: {
    color: color.neutralBackground1,
  },
  secondary: {
    borderColor: color.neutralStroke1,
  },
  nav: {
    paddingHorizontal: space.s,
  },
  selected: {
    backgroundColor: color.brandBackground2,
  },
  focus: {
    borderColor: color.focusStroke,
  },
  disabled: {
    backgroundColor: color.paper,
    borderColor: color.subtleStroke,
  },
  disabledText: {
    color: color.neutralForeground2,
  },
});
