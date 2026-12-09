import { Link, usePathname, type Href } from "expo-router";
import Head from "expo-router/head";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode, type Ref } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { createThemedStyles, useAppearance } from "./appearance";
import { buildRevision, buildStamp } from "./build-stamp";
import { radius, space, webFocus } from "./tokens";

type ActionProps = { children: string; label?: string; expanded?: boolean; ref?: Ref<ComponentRef<typeof Pressable>>; variant?: "primary" | "secondary" | "nav" | "tab" | "entry" | "danger" } & (
  | { href: Href; current?: boolean; onPress?: never; disabled?: never; selected?: never }
  | ({ selected?: boolean; href?: never; current?: never } & (
    | { onPress: () => void; disabled?: boolean }
    | { onPress?: never; disabled: true }
  ))
);

export function Action({ children, label, href, onPress, variant = "primary", current, disabled, selected, expanded, ref }: ActionProps) {
  const styles = useStyles();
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
    current && styles.current,
    selected && styles.selectedBorder,
    focused && styles.focus,
    disabled && styles.disabled,
  ]);
  const pressable = (
    <Pressable
      ref={ref}
      accessibilityRole={href ? "link" : "button"}
      accessibilityLabel={label}
      aria-current={current ? "page" : undefined}
      aria-pressed={selected}
      aria-expanded={expanded}
      accessibilityState={Platform.OS !== "web" && selected !== undefined ? { selected } : undefined}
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
      <Text style={[styles.actionText, variant === "entry" && styles.entryText, variant === "tab" && styles.tabText,
        (primary || danger) && styles.onColorText, disabled && styles.disabledText]}>
        {children}
      </Text>
    </Pressable>
  );
  return href ? <Link href={href} asChild>{pressable}</Link> : pressable;
}

export const accountHref = "/account" as const;

export function focusInView(target: { focus: () => void } | null, block: "nearest" | "start" | "center" = "nearest") {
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

const webStampProps = Platform.OS === "web" && buildRevision ? { dataSet: { buildRevision } } : {};

export function SiteFrame({ children, badge, diary = false }: { children: ReactNode; badge?: string; diary?: boolean }) {
  const styles = useStyles();
  const path = usePathname();
  const { width } = useWindowDimensions();
  const compact = width < 600;
  const gutters = Platform.OS === "web" && width >= 1040 ? { paddingHorizontal: Math.min(80, Math.round(width * 0.035)) } : undefined;
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);

  useEffect(() => {
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [path]);

  return (
    <ScrollView ref={scroll} nativeID="notebook-viewport" style={styles.viewport} keyboardShouldPersistTaps="handled">
      <View role="banner" style={styles.banner}>
        <View style={[styles.bannerInner, gutters, compact && styles.compact, compact && styles.compactBanner]}>
          <View style={styles.identity}>
            <PlateStamp />
            <View style={styles.wordmark}>
              <Text style={styles.brand}>NomNomCam</Text>
              <Text {...webStampProps} testID="build-stamp" style={styles.buildStamp}>{buildStamp}</Text>
            </View>
          </View>
          <View role="navigation" accessibilityLabel="Primary" style={[styles.navigation, compact && styles.compactNavigation]}>
            {navigation.map(({ href, label }) => (
              <View key={href} style={compact && styles.compactTab}>
                <Action href={diary ? { pathname: href, params: { diary: "1" } } : href} variant="tab"
                  current={path === href || href === "/history" && path.startsWith("/meal/")}>{label}</Action>
              </View>
            ))}
            <View style={compact && styles.compactTab}>
              <Action href={accountHref} variant="tab" current={path === accountHref}>Account</Action>
            </View>
          </View>
          <AppearanceChoices />
        </View>
      </View>
      <View role="main" testID="notebook-frame" style={[styles.main, gutters, compact && styles.compact]}>{children}</View>
      {badge && (
        <View role="contentinfo" style={[styles.footer, gutters, compact && styles.compact]}>
          <View style={styles.footerRule}><Caption>{badge}</Caption></View>
        </View>
      )}
    </ScrollView>
  );
}

function AppearanceChoices() {
  const styles = useStyles();
  const { preference, setPreference } = useAppearance();
  return (
    <View role="group" accessibilityLabel="Appearance" style={styles.appearance}>
      <Caption>Appearance</Caption>
      <View style={styles.appearanceChoices}>
        {([["system", "System"], ["light", "Light"], ["dark", "Dark"]] as const).map(([value, name]) => (
          <Action key={value} variant="nav" selected={preference === value} onPress={() => setPreference(value)}>{name}</Action>
        ))}
      </View>
    </View>
  );
}

export function PlateStamp({ large = false }: { large?: boolean }) {
  const styles = useStyles();
  return (
    <View aria-hidden accessibilityElementsHidden pointerEvents="none" style={[styles.stamp, large && styles.stampLarge]}>
      {large && <View style={styles.stampRules} />}
      <View style={[styles.stampRing, large && styles.stampRingLarge]} />
      <View style={[styles.stampInset, large && styles.stampInsetLarge]} />
      <View style={[styles.stampDot, large && styles.stampDotLarge]} />
    </View>
  );
}

export function Page({ title, eyebrow, description, meta, children }: {
  title: string; eyebrow?: string; description?: string; meta?: ReactNode; children: ReactNode;
}) {
  const styles = useStyles();
  return (
    <View style={styles.page}>
      <Head><title>{`${title} | NomNomCam`}</title></Head>
      <View style={styles.intro}>
        {eyebrow && <Kicker>{eyebrow}</Kicker>}
        <Heading level={1}>{title}</Heading>
        {description && <Body>{description}</Body>}
        {meta}
      </View>
      {children}
    </View>
  );
}

export function Heading({ level, children, id }: { level: 1 | 2 | 3; children: ReactNode; id?: string }) {
  const styles = useStyles();
  const compact = useWindowDimensions().width < 600;
  return (
    <Text nativeID={id} role="heading" aria-level={level} style={[styles[`heading${level}`], compact && level === 1 && styles.compactHeading]}>
      {children}
    </Text>
  );
}

export function Body({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return <Text style={styles.body}>{children}</Text>;
}

export function Caption({ children, tone = "neutral", selectable }: { children: ReactNode; tone?: "neutral" | "error"; selectable?: boolean }) {
  const styles = useStyles();
  return <Text selectable={selectable} style={[styles.caption, tone === "error" && styles.errorText]}>{children}</Text>;
}

export function Message({ children, detail, error = false }: { children: ReactNode; detail?: string; error?: boolean }) {
  return (
    <View role={error ? "alert" : "status"}>
      <Caption tone={error ? "error" : "neutral"}>{children}</Caption>
      {detail && <Caption selectable>{detail}</Caption>}
    </View>
  );
}

export function Kicker({ children, tone }: { children: ReactNode; tone?: "review" }) {
  const styles = useStyles();
  return <Text style={[styles.kicker, tone === "review" && styles.reviewKicker]}>{children}</Text>;
}

export function Card({ children, testID }: { children: ReactNode; testID?: string }) {
  const styles = useStyles();
  const compact = useWindowDimensions().width < 600;
  return <View style={[styles.card, compact && styles.compactCard]} testID={testID}>{children}</View>;
}

export function LedgerSection({ children, testID }: { children: ReactNode; testID?: string }) {
  const styles = useStyles();
  return <View style={styles.ledgerSection} testID={testID}>{children}</View>;
}

export function NotebookGrid({ summary, detail, detailFirst = false }: { summary: ReactNode; detail: ReactNode; detailFirst?: boolean }) {
  const styles = useStyles();
  const wide = useWindowDimensions().width >= 820;
  const summaryColumn = <View key="summary" style={[styles.column, wide && styles.leftColumn]}>{summary}</View>;
  const detailColumn = <View key="detail" style={[styles.column, wide && styles.rightColumn]}>{detail}</View>;
  return (
    <View style={[styles.grid, wide && styles.gridWide]}>
      {detailFirst ? [detailColumn, summaryColumn] : [summaryColumn, detailColumn]}
    </View>
  );
}

export function ActionGroup({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return <View style={styles.actionGroup}>{children}</View>;
}

export function Callout({ heading, children, action }: { heading: string; children: ReactNode; action?: ReactNode }) {
  const styles = useStyles();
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

const frame = { width: "100%", alignSelf: "center", paddingHorizontal: space.xl, ...(Platform.OS !== "web" && { maxWidth: 1040 }) } as const;
const editorial = Platform.select({ web: 'Georgia, "Times New Roman", serif', ios: "Georgia", default: "serif" });

const useStyles = createThemedStyles((color) => StyleSheet.create({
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
    paddingVertical: space.m,
  },
  compactBanner: {
    flexDirection: "column",
    alignItems: "stretch",
    paddingTop: space.s,
    paddingBottom: space.s,
  },
  identity: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.s,
    minHeight: 44,
    flexShrink: 1,
  },
  wordmark: { minWidth: 0 },
  stamp: {
    alignItems: "center",
    justifyContent: "center",
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: color.paper,
  },
  stampLarge: {
    width: 142,
    height: 110,
    borderRadius: 24,
    backgroundColor: color.brandBackground2,
  },
  stampRules: {
    position: "absolute",
    top: 23,
    right: 12,
    bottom: 23,
    left: 12,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: color.fieldStroke,
    opacity: 0.35,
    transform: [{ rotate: "-12deg" }],
  },
  stampRing: {
    position: "absolute",
    width: 25,
    height: 25,
    borderRadius: 40,
    borderWidth: 1,
    borderColor: color.brandForeground,
    backgroundColor: color.neutralBackground1,
  },
  stampRingLarge: { width: 82, height: 82, borderRadius: 41 },
  stampInset: {
    position: "absolute",
    width: 16,
    height: 16,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: color.brandForeground,
    transform: [{ translateX: -1 }, { translateY: 1 }],
  },
  stampInsetLarge: {
    width: 56,
    height: 56,
    transform: [{ translateX: -4 }, { translateY: 2 }],
  },
  stampDot: {
    position: "absolute",
    right: 7,
    top: 7,
    width: 5,
    height: 5,
    borderRadius: 12,
    backgroundColor: color.clay,
  },
  stampDotLarge: { width: 13, height: 13, right: 37, top: 24 },
  brand: {
    color: color.neutralForeground1,
    fontFamily: editorial,
    fontSize: 24,
    fontWeight: "600",
    letterSpacing: -0.5,
    lineHeight: 28,
  },
  buildStamp: {
    color: color.neutralForeground2,
    fontSize: 13,
    lineHeight: 18,
    fontVariant: ["tabular-nums"],
  },
  navigation: {
    flexDirection: "row",
    gap: 2,
  },
  compactNavigation: { width: "100%" },
  compactTab: { flex: 1, minWidth: 0 },
  appearance: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space.s },
  appearanceChoices: { flexDirection: "row", flexWrap: "wrap", gap: 2 },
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
    paddingTop: space.l,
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
  ledgerSection: {
    minWidth: 0,
    gap: space.m,
    paddingTop: space.l,
    borderTopWidth: 1,
    borderTopColor: color.subtleStroke,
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
    backgroundColor: color.neutralBackground1,
    borderWidth: 1,
    borderColor: color.subtleStroke,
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
    fontFamily: editorial,
    fontSize: 48,
    fontWeight: "400",
    lineHeight: 56,
    letterSpacing: -1.3,
  },
  compactHeading: {
    fontSize: 38,
    lineHeight: 44,
    letterSpacing: -0.8,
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
    maxWidth: 760,
    color: color.neutralForeground2,
    fontSize: 16,
    lineHeight: 24,
  },
  caption: {
    maxWidth: 760,
    color: color.neutralForeground2,
    fontSize: 14,
    lineHeight: 20,
  },
  errorText: {
    color: color.dangerForeground,
  },
  kicker: {
    color: color.brandForeground,
    fontSize: 13,
    lineHeight: 20,
    fontWeight: "700",
    letterSpacing: 1.15,
    textTransform: "uppercase",
  },
  reviewKicker: { color: color.reviewForeground },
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
    paddingHorizontal: 10,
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
    color: color.foregroundOnAccent,
  },
  secondary: {
    borderWidth: 1,
    borderColor: color.fieldStroke,
    backgroundColor: color.neutralBackground1,
  },
  nav: {
    paddingHorizontal: space.xs,
  },
  tab: {
    alignSelf: "stretch",
    paddingHorizontal: space.xs,
  },
  tabText: {
    fontSize: 13,
    ...(Platform.OS === "web" && { whiteSpace: "nowrap" as const }),
  },
  entry: {
    alignSelf: "flex-start",
    paddingHorizontal: space.xs,
    marginLeft: -space.xs,
    paddingVertical: 0,
  },
  entryText: {
    fontSize: 17,
    lineHeight: 23,
    textAlign: "left",
    textDecorationLine: "underline",
    textDecorationColor: color.brandForeground,
  },
  selected: {
    backgroundColor: color.brandBackground2,
  },
  current: { borderBottomColor: color.brandForeground },
  selectedBorder: { borderColor: color.brandForeground },
  focus: {
    ...(Platform.OS === "web" ? webFocus(color) : { borderColor: color.focusStroke }),
  },
  disabled: {
    backgroundColor: color.paper,
    borderColor: color.subtleStroke,
  },
  disabledText: {
    color: color.neutralForeground2,
  },
}));
